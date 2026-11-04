import blessed from 'neo-blessed';
import type { DeleteWorld } from '@models/docker';
import type { Location, PanelFocus, ResourceKind, ResourceRef, ViewId } from '@models/nav';
import { ActionRunner } from '@ui/action-runner';
import { cleanupDialog, type Cleanup } from '@ui/bulk-actions';
import { ConfirmDialog } from '@ui/containers/confirm-dialog';
import { markedDialog, rowDialog, type DeleteKind, type DeleteOutcome } from '@ui/delete-dialogs';
import { FilterBar } from '@ui/filter-bar';
import { filteredHints, markedHints, type FooterContext, type FooterHints, type Hint } from '@ui/footer';
import { bindMarkKeys, createMarksBox, drawMarksBox, markCell, MARK_GUTTER } from '@ui/mark-keys';
import type { TabNav, ViewTab } from '@ui/view-tab';
import { t } from '@theme';
import { filterItems, type FilterFields } from '@utils/filter';
import { errorMessage, escapeTags, padEnd, truncate } from '@utils/format';
import { Marks } from '@utils/marks';
import {
  createCenteredMessage,
  createHeaderBar,
  createListWidget,
  listSelected,
  type Dims,
  type RunMutation,
} from '@ui/widgets';

type Handler = () => void;
type MessageHandler = (message: string) => void;

export interface ResourceColumn<T> {
  /** Header label; truncated to the column width so it can never overflow. */
  header: string;
  /** Fraction of the inner width; the final column absorbs the remainder. */
  weight: number;
  /** Colored cell content, already truncated to fit `width` (the base pads it). */
  render: (item: T, width: number) => string;
}

/** A detail panel over the list, as the tab drives it. `ContainerDetail`'s shape, keyed by `getKey`. */
export interface ResourceDetail<T> {
  readonly box: blessed.Widgets.BoxElement;
  show(item: T): void;
  update(item: T): void;
  /** Safe to call when hidden. */
  hide(): void;
  isVisible(): boolean;
  focusedSection(): string | null;
  focusedHints(): Hint[] | null;
  getFocus(): PanelFocus | undefined;
  setFocus(focus: PanelFocus | undefined): void;
  on(event: 'close-request', handler: Handler): void;
  on(event: 'section', handler: (section: string | null) => void): void;
  on(event: 'goto', handler: (ref: ResourceRef) => void): void;
  on(event: 'info' | 'error', handler: MessageHandler): void;
}

export interface ResourceDetailConfig<T> {
  /** What links to these rows point at. A ref's `id` is the row's `getKey`. */
  kind: ResourceKind;
  /** Human name for messages, when the key isn't one (an image ID, say). */
  label?: (item: T) => string;
  create: (screen: blessed.Widgets.Screen, dims: Dims) => ResourceDetail<T>;
  /** Footer hints while the panel is open with no section selected; a selected one brings its own. */
  footer: FooterContext;
}

/** How a list deletes: its rows one at a time and marked, and by kind (`D`). */
export interface DeletePolicy<T> extends DeleteKind<T> {
  /** What `D` offers to delete all of at once. */
  cleanups: Cleanup<T>[];
  /** `d` on one row, where it has more ways to go than the usual (an image's tags). */
  one?: (item: T, world: DeleteWorld) => DeleteOutcome;
}

export interface ResourceListConfig<T> {
  view: ViewId;
  /** Footer hints over the list. */
  footer: FooterContext;
  delete: DeletePolicy<T>;
  /** Stable key used to preserve the selection across refreshes. */
  getKey: (item: T) => string;
  /** Shown centered when the list is empty (e.g. `No networks`). */
  emptyMessage: string;
  columns: ResourceColumn<T>[];
  /** The text `/` matches a row on. */
  filterFields: (item: T) => FilterFields;
  /** ↵ opens this panel on the selected row, and links to the row's kind land in it. */
  detail?: ResourceDetailConfig<T>;
}

/**
 * Shared machinery for the flat "resource list" tabs (Images / Volumes / Networks):
 * a header bar over a bordered list, `d`-to-delete, selection preservation across polls, `/` to
 * filter, an optional detail panel, and the `ViewTab` contract.
 *
 * Rows can be marked (`Space`, `a` for every row shown, Esc to drop them), and `d` then deletes
 * every marked one that can go. `D` deletes by kind instead (every dangling volume), among the rows
 * the filter shows. Marks are by key: they survive polls and filters, and a row that disappears
 * takes its mark with it. Concrete tabs supply only their columns, delete policy and detail via
 * config.
 *
 * The tab never fetches: App owns the listings and pushes them in via `setData`, and
 * deletions go through the injected `runMutation` so an in-flight poll can't resurrect
 * the removed row. Opening and closing the detail go through `nav`, so they're history steps.
 */
export class ResourceListTab<T> implements ViewTab {
  readonly view: ViewId;
  private screen: blessed.Widgets.Screen;
  private wrapper: blessed.Widgets.BoxElement;
  private headerBox: blessed.Widgets.BoxElement;
  readonly list: blessed.Widgets.ListElement;
  private messageBox: blessed.Widgets.BoxElement;
  /** `N marked`, drawn into the list frame's top border. */
  private marksBox: blessed.Widgets.BoxElement;
  private confirmDialog: ConfirmDialog;
  private runner: ActionRunner;
  private filterBar: FilterBar;
  private detail: ResourceDetail<T> | null = null;
  /** Key of the item the detail shows. */
  private detailKey: string | null = null;

  /** Everything App pushed; `shown` is what the filter lets through, row for row with the list. */
  private items: T[] = [];
  private shown: T[] = [];
  /** Keys of the marked rows, shown or not. */
  private readonly marks = new Marks();
  /** Everything App lists, joined: what a deletion looks at to know what else it touches. */
  private world: DeleteWorld = { containers: [], images: [], volumes: [], networks: [] };
  private active = false;
  private updating = false;
  private contextHandlers: Handler[] = [];
  private errorHandlers: MessageHandler[] = [];
  private infoHandlers: MessageHandler[] = [];

  private readonly handleEnter = () => {
    // Screen keys fire before the focused panel's own: with the detail up, ↵ is the panel's.
    if (!this.active || this.isOverlayOpen() || !this.config.detail) return;
    const item = this.selected();
    if (item) this.nav.open({ kind: 'detail', ref: this.refOf(item) });
  };

  private readonly handleD = () => {
    if (!this.active || this.isInert()) return;
    const panel = this.detail?.isVisible() ?? false;
    // A detail is about its one subject; the marks are the list's.
    if (!panel && this.marks.size > 0) {
      this.removeMarked();
      return;
    }
    const item = panel ? this.shownItem() : this.selected();
    if (!item) {
      this.emitInfo('Nothing to delete');
      return;
    }
    const policy = this.config.delete;
    this.runner.offer(policy.one?.(item, this.world) ?? rowDialog(policy, item, this.world), () => {
      if (panel) this.nav.open(null);
    });
  };

  private readonly handleShiftD = () => {
    // Clean-up is about the list; over a panel, that's not what's on screen.
    if (!this.active || this.isOverlayOpen()) return;
    const policy = this.config.delete;
    const pool = this.shown.filter((i) => !policy.never?.(i, this.world) && policy.usersOf(i).length === 0);
    const shown = this.filterBar.isActive() ? this.shown.length : undefined;
    this.runner.confirm(cleanupDialog(policy, policy.cleanups, pool, shown, this.world));
  };

  constructor(
    screen: blessed.Widgets.Screen,
    dims: Dims,
    private readonly config: ResourceListConfig<T>,
    private readonly runMutation: RunMutation,
    private readonly nav: TabNav,
  ) {
    this.screen = screen;
    this.view = config.view;

    this.wrapper = blessed.box({
      parent: screen,
      top: dims.top,
      left: dims.left,
      width: dims.width,
      height: dims.height,
      hidden: true,
    });

    this.headerBox = createHeaderBar(this.wrapper);
    this.list = createListWidget(this.wrapper);
    this.messageBox = createCenteredMessage(this.wrapper);
    // After the list, so it draws over its top border.
    this.marksBox = createMarksBox(this.wrapper);

    this.list.on('select item', () => {
      if (!this.updating) this.emitContext();
    });

    bindMarkKeys(this.list, {
      toggle: () => this.toggleMark(),
      toggleAll: () => this.setMarks(() => this.marks.toggleAll(this.shown.map(config.getKey))),
      filterActive: () => this.filterBar.isActive(),
      clear: () => {
        if (this.marks.size > 0) this.setMarks(() => this.marks.clear());
      },
    });

    this.confirmDialog = new ConfirmDialog(screen);
    this.runner = new ActionRunner({
      dialog: this.confirmDialog,
      runMutation: this.runMutation,
      refocus: () => {
        this.list.focus();
        this.screen.render();
      },
      info: (msg) => this.emitInfo(msg),
      error: (msg) => this.emitError(msg),
    });

    this.filterBar = new FilterBar(screen, this.list);
    this.filterBar.on('change', () => {
      this.render({ toTop: true });
      this.emitContext();
    });
    this.filterBar.on('state', () => this.emitContext());

    if (config.detail) {
      const detail = config.detail.create(screen, dims);
      detail.on('close-request', () => this.nav.open(null));
      detail.on('goto', (ref) => this.nav.follow(ref));
      detail.on('section', () => this.emitContext());
      detail.on('info', (msg) => this.infoHandlers.forEach((h) => h(msg)));
      detail.on('error', (msg) => this.emitError(msg));
      this.detail = detail;
    }
  }

  on(event: 'context', handler: Handler): void;
  on(event: 'error' | 'info', handler: MessageHandler): void;
  on(event: 'context' | 'error' | 'info', handler: Handler | MessageHandler): void {
    if (event === 'context') this.contextHandlers.push(handler as Handler);
    if (event === 'error') this.errorHandlers.push(handler as MessageHandler);
    if (event === 'info') this.infoHandlers.push(handler as MessageHandler);
  }

  isOverlayOpen(): boolean {
    return this.isInert() || (this.detail?.isVisible() ?? false);
  }

  isInert(): boolean {
    return this.confirmDialog.isVisible() || this.filterBar.isEditing();
  }

  showLoading(): void {
    this.messageBox.setContent(t.comment('  Loading...'));
    this.messageBox.show();
  }

  show(): void {
    if (this.active) return;
    this.active = true;
    this.wrapper.show();
    this.list.focus();
    this.screen.key(['enter'], this.handleEnter);
    this.screen.key(['d'], this.handleD);
    this.screen.key(['S-d'], this.handleShiftD);
    this.emitContext();
  }

  hide(): void {
    if (!this.active) return;
    this.active = false;
    this.detail?.hide();
    this.filterBar.stop();
    this.wrapper.hide();
    this.confirmDialog.hide();
    this.screen.removeKey('enter', this.handleEnter);
    this.screen.removeKey('d', this.handleD);
    this.screen.removeKey('S-d', this.handleShiftD);
  }

  location(): Location {
    const item = this.selected();
    const loc: Location = { view: this.view, ...(item ? { selection: this.config.getKey(item) } : {}) };
    const shown = this.detail?.isVisible() ? this.shownItem() : undefined;
    if (!shown || !this.detail) return loc;
    const focus = this.detail.getFocus();
    const ref = this.refOf(shown);
    return { ...loc, panel: focus ? { kind: 'detail', ref, focus } : { kind: 'detail', ref } };
  }

  restore(loc: Location): boolean {
    const panel = loc.panel;
    const key = panel?.ref.id ?? loc.selection;
    if (key !== undefined) this.selectKey(key);

    const target = panel ? this.items.find((i) => this.config.getKey(i) === panel.ref.id) : undefined;
    if (!panel || !target) {
      this.closeDetail();
      return !panel;
    }
    // No detail here: a link lands on its row, which is now selected.
    if (this.detail && panel.kind === 'detail') {
      if (this.detailKey !== panel.ref.id || !this.detail.isVisible()) this.detail.show(target);
      this.detailKey = panel.ref.id;
      this.detail.setFocus(panel.focus);
    }
    this.emitContext();
    this.screen.render();
    return true;
  }

  has(ref: ResourceRef): boolean {
    return ref.kind === this.config.detail?.kind && this.items.some((i) => this.config.getKey(i) === ref.id);
  }

  footerContext(): FooterHints {
    if (this.filterBar.isEditing()) return 'filter';
    if (this.detail?.isVisible()) return this.detail.focusedHints() ?? this.config.detail!.footer;
    const filtered = this.filterBar.isActive();
    const hints = filtered ? filteredHints(this.config.footer) : this.config.footer;
    return this.marks.size > 0 ? markedHints(hints, this.marks.size, filtered) : hints;
  }

  setData(items: T[]): void {
    this.items = items;
    this.marks.retain(items.map(this.config.getKey));
    this.render({ toTop: false });

    if (this.detail?.isVisible()) {
      const shown = this.shownItem();
      if (shown) this.detail.update(shown);
      else {
        // Gone under the panel: close it directly. Not a step the user took, so no history entry.
        this.detail.hide();
        this.list.focus();
      }
    }

    this.emitContext();
  }

  setWorld(world: DeleteWorld): void {
    this.world = world;
  }

  /** Re-render the current dataset (useful after terminal resize). */
  redraw(): void {
    this.setData(this.items);
  }

  /**
   * The rows the filter lets through, keeping the selected one where it still shows. Otherwise the
   * cursor goes to the top on a new query (`toTop`), or stays at its index when a poll removed it.
   */
  private render({ toTop }: { toTop: boolean }): void {
    this.updating = true;

    const prevIdx = listSelected(this.list);
    const prev = this.shown[prevIdx];
    const prevKey = prev ? this.config.getKey(prev) : undefined;

    const query = this.filterBar.query();
    this.shown = filterItems(this.items, query, this.config.filterFields);
    this.messageBox.hide();

    const innerWidth = Math.max(10, (this.list.width as number) - 2);
    const widths = this.calcWidths(innerWidth - MARK_GUTTER);

    this.renderHeader(widths);

    const rows = this.shown.map((item) => this.buildRow(item, widths));
    this.list.setItems(rows as unknown as blessed.Widgets.BlessedElement[]);

    const foundIdx = prevKey !== undefined ? this.indexOf(prevKey) : -1;
    const fallback = toTop ? 0 : prevIdx;
    this.list.select(Math.min(foundIdx >= 0 ? foundIdx : fallback, Math.max(0, this.shown.length - 1)));

    this.updating = false;

    if (this.shown.length === 0) {
      const msg =
        this.items.length === 0
          ? this.config.emptyMessage
          : `No matches for ${t.fg(escapeTags(query.trim()))}`;
      this.messageBox.setContent(t.comment(`  ${msg}`));
      this.messageBox.show();
    }

    this.filterBar.setCount(this.shown.length, this.items.length);
    drawMarksBox(this.marksBox, this.marks.size);
  }

  /** Marks or unmarks the row under the cursor, then moves down: a run of rows is a run of Spaces. */
  private toggleMark(): void {
    const item = this.selected();
    if (!item) return;
    const key = this.config.getKey(item);
    this.list.down(1);
    this.setMarks(() => this.marks.toggle(key));
  }

  private setMarks(change: () => void): void {
    change();
    this.render({ toTop: false });
    this.emitContext();
    this.screen.render();
  }

  /** `d` with rows marked: all of them, hidden by the filter or not, but for those that can't go. */
  private removeMarked(): void {
    const marked = this.items.filter((i) => this.marks.has(this.config.getKey(i)));
    if (marked.length === 0) return;
    const shown = new Set(this.shown.map(this.config.getKey));
    this.runner.offer(
      markedDialog(this.config.delete, marked, this.world, (i) => !shown.has(this.config.getKey(i))),
    );
  }

  private indexOf(key: string): number {
    return this.shown.findIndex((i) => this.config.getKey(i) === key);
  }

  private selected(): T | undefined {
    return this.shown[listSelected(this.list)];
  }

  private shownItem(): T | undefined {
    return this.items.find((i) => this.config.getKey(i) === this.detailKey);
  }

  private refOf(item: T): ResourceRef {
    const detail = this.config.detail!;
    const label = detail.label?.(item);
    const ref: ResourceRef = { kind: detail.kind, id: this.config.getKey(item) };
    return label ? { ...ref, label } : ref;
  }

  /** A row the filter hides is still where history or a link points: the filter makes way. */
  private selectKey(key: string): void {
    if (this.indexOf(key) < 0 && this.items.some((i) => this.config.getKey(i) === key)) {
      this.filterBar.clear();
    }
    const idx = this.indexOf(key);
    if (idx >= 0) this.list.select(idx);
  }

  private closeDetail(): void {
    if (this.detail?.isVisible()) {
      this.detail.hide();
      this.list.focus();
    }
    this.emitContext();
    this.screen.render();
  }

  private emitContext(): void {
    this.contextHandlers.forEach((h) => h());
  }

  private emitInfo(msg: string): void {
    this.infoHandlers.forEach((h) => h(msg));
  }

  private emitError(err: unknown): void {
    const msg = errorMessage(err);
    this.errorHandlers.forEach((h) => h(msg));
  }

  private calcWidths(inner: number): number[] {
    const cols = this.config.columns;
    const widths: number[] = [];
    let used = 0;
    for (let i = 0; i < cols.length; i++) {
      if (i === cols.length - 1) {
        widths.push(Math.max(1, inner - used));
      } else {
        const w = Math.floor(inner * cols[i].weight);
        widths.push(w);
        used += w;
      }
    }
    return widths;
  }

  private renderHeader(widths: number[]): void {
    const cols = this.config.columns;
    const parts = cols.map((col, i) => {
      const w = widths[i];
      // First column carries a leading space for the list's border, and the gutter for the marks,
      // matching the data offset below.
      const lead = ' '.repeat(1 + MARK_GUTTER);
      if (i === 0) return padEnd(t.comment(`${lead}${truncate(col.header, w - 1)}`), w + lead.length);
      if (i === cols.length - 1) return t.comment(truncate(col.header, w));
      return padEnd(t.comment(truncate(col.header, w)), w);
    });
    this.headerBox.setContent(parts.join(''));
  }

  private buildRow(item: T, widths: number[]): string {
    return (
      markCell(this.marks.has(this.config.getKey(item))) +
      this.config.columns.map((col, i) => padEnd(col.render(item, widths[i]), widths[i])).join('')
    );
  }
}

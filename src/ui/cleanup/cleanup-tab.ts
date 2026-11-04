import blessed from 'neo-blessed';
import type { DeleteWorld } from '@models/docker';
import type { Location, ResourceRef, ViewId } from '@models/nav';
import { t } from '@theme';
import { goingOf, planCleanup, shortReason, type CleanupReport, type CleanupResult } from '@utils/cleanup';
import { cleanupTree, isHeader, markableShown, type TreeHeader, type TreeRow } from '@utils/cleanup-tree';
import { reclaim, reclaimLabel } from '@utils/disk-usage';
import { matchesQuery } from '@utils/filter';
import { errorMessage, escapeTags, humanBytes, oneLine } from '@utils/format';
import { Marks } from '@utils/marks';
import { ActionRunner } from '@ui/action-runner';
import { cleanupLine } from '@ui/cleanup/cleanup-tree-view';
import { ConfirmDialog } from '@ui/containers/confirm-dialog';
import { reclaimDialog } from '@ui/delete-dialogs';
import { FilterBar } from '@ui/filter-bar';
import { filteredHints, markedHints, type FooterHints } from '@ui/footer';
import { bindMarkKeys, createMarksBox, drawMarksBox } from '@ui/mark-keys';
import type { TabNav, ViewTab } from '@ui/view-tab';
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

/**
 * Cleanup: starts from the bytes rather than from an object. Everything that holds disk, in three
 * groups (free to delete, could be deleted, in use), each row saying what deleting it frees. It has
 * the same keys as every list, and deleting goes through a dialog builder and `ActionRunner` like
 * everywhere else: only where the rows come from is new. App owns the report, as it owns the listings.
 */
export class CleanupTab implements ViewTab {
  readonly view: ViewId = 'cleanup';
  private wrapper: blessed.Widgets.BoxElement;
  private headerBox: blessed.Widgets.BoxElement;
  readonly list: blessed.Widgets.ListElement;
  private messageBox: blessed.Widgets.BoxElement;
  private marksBox: blessed.Widgets.BoxElement;
  private confirmDialog: ConfirmDialog;
  private runner: ActionRunner;
  private filterBar: FilterBar;

  private report: CleanupReport | null = null;
  /** The last disk read failed: the figures are as of the one before. */
  /** Why the last read of the disk failed. With a report, its figures may be old. */
  private readError: string | null = null;
  private world: DeleteWorld = { containers: [], images: [], volumes: [], networks: [] };
  private rows: TreeRow[] = [];
  private readonly marks = new Marks();
  /** Why a marked row didn't go, until its mark changes or the next run: footer messages expire. */
  private readonly failures = new Map<string, string>();
  /** Headers the user opened or closed, against where each starts. */
  private readonly flipped = new Set<string>();
  /** The disk figure when the last run started, to say what it freed. */
  private usedBefore = 0;
  private active = false;
  private updating = false;
  private contextHandlers: Handler[] = [];
  private errorHandlers: MessageHandler[] = [];
  private infoHandlers: MessageHandler[] = [];

  private readonly handleEnter = () => {
    if (!this.active || this.isOverlayOpen()) return;
    const row = this.selected();
    if (!row) return;
    if (isHeader(row)) {
      this.flip(row);
      return;
    }
    if (row.row.ref) this.nav.follow(row.row.ref);
    else if (row.row.noDetail) this.emitInfo(row.row.noDetail);
  };

  private readonly handleRight = () => {
    if (!this.active || this.isOverlayOpen()) return;
    const row = this.selected();
    if (row && isHeader(row) && !row.expanded) this.flip(row);
  };

  private readonly handleLeft = () => {
    if (!this.active || this.isOverlayOpen()) return;
    const row = this.selected();
    if (!row) return;
    if (isHeader(row) && row.expanded) {
      this.flip(row);
      return;
    }
    // On an object or a closed header: to the header above it.
    const at = this.rows.indexOf(row);
    const depth = levelOf(row);
    for (let i = at - 1; i >= 0; i--) {
      if (levelOf(this.rows[i]) < depth) {
        this.list.select(i);
        this.emitContext();
        this.screen.render();
        return;
      }
    }
  };

  private readonly handleD = () => {
    if (!this.active || this.isInert() || !this.report) return;
    if (this.marks.size > 0) {
      this.offerDelete(this.marks.list());
      return;
    }
    const row = this.selected();
    if (!row) {
      this.emitInfo('Nothing to delete');
    } else if (isHeader(row)) {
      this.emitInfo('Nothing marked');
    } else {
      this.offerDelete([row.row.key]);
    }
  };

  private readonly handleShiftD = () => {
    if (!this.active || this.isInert()) return;
    this.emitInfo('Space marks, d deletes: this view is the clean-up');
  };

  constructor(
    private readonly screen: blessed.Widgets.Screen,
    dims: Dims,
    private readonly runMutation: RunMutation,
    private readonly nav: TabNav,
  ) {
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
    this.marksBox = createMarksBox(this.wrapper);

    this.list.on('select item', () => {
      if (!this.updating) this.emitContext();
    });

    bindMarkKeys(this.list, {
      toggle: () => this.toggleMark(),
      toggleAll: () => this.toggleAll(),
      filterActive: () => this.filterBar.isActive(),
      clear: () => {
        if (this.marks.size === 0) return;
        this.failures.clear();
        this.setMarks(() => this.marks.clear());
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
      this.render();
      this.emitContext();
    });
    this.filterBar.on('state', () => this.emitContext());
  }

  on(event: 'context', handler: Handler): void;
  on(event: 'error' | 'info', handler: MessageHandler): void;
  on(event: 'context' | 'error' | 'info', handler: Handler | MessageHandler): void {
    if (event === 'context') this.contextHandlers.push(handler as Handler);
    if (event === 'error') this.errorHandlers.push(handler as MessageHandler);
    if (event === 'info') this.infoHandlers.push(handler as MessageHandler);
  }

  show(): void {
    if (this.active) return;
    this.active = true;
    this.wrapper.show();
    this.list.focus();
    this.screen.key(['enter'], this.handleEnter);
    this.screen.key(['right'], this.handleRight);
    this.screen.key(['left'], this.handleLeft);
    this.screen.key(['d'], this.handleD);
    this.screen.key(['S-d'], this.handleShiftD);
    this.render();
    this.emitContext();
  }

  hide(): void {
    if (!this.active) return;
    this.active = false;
    this.filterBar.stop();
    this.wrapper.hide();
    this.confirmDialog.hide();
    this.screen.removeKey('enter', this.handleEnter);
    this.screen.removeKey('right', this.handleRight);
    this.screen.removeKey('left', this.handleLeft);
    this.screen.removeKey('d', this.handleD);
    this.screen.removeKey('S-d', this.handleShiftD);
  }

  showLoading(): void {
    this.showMessage(t.comment('  Reading disk usage…'));
  }

  private showMessage(content: string, height = 1): void {
    this.messageBox.height = height;
    this.messageBox.setContent(content);
    this.messageBox.show();
  }

  redraw(): void {
    this.render();
  }

  setWorld(world: DeleteWorld): void {
    this.world = world;
  }

  /** What App last worked out. Null until every listing and df are in. */
  setReport(report: CleanupReport | null, readError: string | null): void {
    this.report = report;
    this.readError = readError;
    if (report) {
      const keys = report.rows.map((r) => r.key);
      this.marks.retain(keys);
      const present = new Set(keys);
      for (const key of this.failures.keys()) if (!present.has(key)) this.failures.delete(key);
    }
    this.render();
    this.emitContext();
  }

  location(): Location {
    const row = this.selected();
    return { view: this.view, ...(row ? { selection: row.id } : {}) };
  }

  restore(loc: Location): boolean {
    if (loc.selection !== undefined) this.selectId(loc.selection);
    this.list.focus();
    this.emitContext();
    this.screen.render();
    return !loc.panel;
  }

  /** Nothing links here: objects' details live in their own views. */
  has(_ref: ResourceRef): boolean {
    return false;
  }

  footerContext(): FooterHints {
    if (this.filterBar.isEditing()) return 'filter';
    const filtered = this.filterBar.isActive();
    const hints = filtered ? filteredHints('cleanup') : 'cleanup';
    return this.marks.size > 0 ? markedHints(hints, this.marks.size, filtered) : hints;
  }

  isOverlayOpen(): boolean {
    return this.isInert();
  }

  isInert(): boolean {
    return this.confirmDialog.isVisible() || this.filterBar.isEditing();
  }

  private selected(): TreeRow | undefined {
    return this.rows[listSelected(this.list)];
  }

  private selectId(id: string): void {
    const idx = this.rows.findIndex((r) => r.id === id);
    if (idx >= 0) this.list.select(idx);
  }

  private flip(row: TreeHeader): void {
    if (this.flipped.has(row.id)) this.flipped.delete(row.id);
    else this.flipped.add(row.id);
    this.render();
    this.emitContext();
    this.screen.render();
  }

  private toggleMark(): void {
    const row = this.selected();
    if (!row) return;
    if (isHeader(row)) {
      if (row.markable.length === 0) {
        this.emitError(`Nothing under ${row.label} can be marked: it is all in use`);
        return;
      }
      this.setMarks(() => this.marks.toggleAll(row.markable));
      return;
    }
    if (row.row.reason) {
      this.emitError(`Cannot delete ${row.row.name}: ${row.row.reason}`);
      return;
    }
    this.failures.delete(row.row.key);
    this.list.down(1);
    this.setMarks(() => this.marks.toggle(row.row.key));
  }

  private toggleAll(): void {
    if (!this.report) return;
    const keys = markableShown(this.report, this.filterBar.query());
    this.setMarks(() => this.marks.toggleAll(keys));
  }

  private setMarks(change: () => void): void {
    change();
    this.render();
    this.emitContext();
    this.screen.render();
  }

  private offerDelete(keys: string[]): void {
    const report = this.report;
    if (!report) return;
    const query = this.filterBar.query();
    const hidden = new Set(report.rows.filter((r) => !matchesQuery(query, r.filter)).map((r) => r.key));
    this.runner.offer(
      reclaimDialog(
        keys,
        report,
        this.world,
        {
          started: () => {
            this.usedBefore = this.report?.used ?? 0;
            this.failures.clear();
          },
          settled: (result) => this.settle(result),
          freed: () => (this.readError !== null || !this.report ? null : this.usedBefore - this.report.used),
        },
        (key) => hidden.has(key),
      ),
    );
  }

  /** What went loses its mark; what didn't keeps it, with why on the row. */
  private settle({ removed, failed, skipped }: CleanupResult): void {
    this.marks.unmark(removed);
    for (const { key, reason } of [...failed, ...skipped]) this.failures.set(key, reason);
    this.render();
  }

  private render(): void {
    this.updating = true;
    const before = this.selected()?.id;
    const beforeIdx = listSelected(this.list);
    const report = this.report;
    this.rows = report
      ? cleanupTree(report, {
          flipped: this.flipped,
          query: this.filterBar.query(),
          marked: (key) => this.marks.has(key),
          failures: this.failures,
        })
      : [];

    const width = Math.max(10, Number(this.list.width) - 2);
    this.list.setItems(
      this.rows.map((r) => cleanupLine(r, width)) as unknown as blessed.Widgets.BlessedElement[],
    );
    const at = before === undefined ? -1 : this.rows.findIndex((r) => r.id === before);
    this.list.select(Math.min(at >= 0 ? at : beforeIdx, Math.max(0, this.rows.length - 1)));
    this.updating = false;

    this.renderHeader(report);
    this.renderMessage(report);
    drawMarksBox(this.marksBox, this.marks.size);
    const total = report?.rows.length ?? 0;
    this.filterBar.setCount(this.rows.filter((r) => !isHeader(r)).length, total);
  }

  private renderHeader(report: CleanupReport | null): void {
    if (!report) {
      this.headerBox.setContent('');
      return;
    }
    const parts = [
      ` on disk ${humanBytes(report.used)} · reclaimable ${reclaimLabel(report.reclaimable)}`,
      ...(this.readError !== null ? ["couldn't read disk usage: figures may be old"] : []),
    ];
    let line = t.comment(escapeTags(parts.join(' · ')));
    const marked = this.markedFigure(report);
    if (marked) line += `   ${t.yellow(escapeTags(marked))}`;
    this.headerBox.setContent(line);
  }

  /** The marks as every pick that can go would take them, `a` being the most. */
  private markedFigure(report: CleanupReport): string {
    if (this.marks.size === 0) return '';
    const plan = planCleanup(this.marks.list(), report, this.world, 'a');
    const figure = reclaim(report.model, goingOf(plan.rows));
    const more = figure.upTo > 0 ? ` (+ up to ${humanBytes(figure.upTo)} once the build cache goes)` : '';
    return `✓ ${this.marks.size} marked · frees ${reclaimLabel(figure)}${more}`;
  }

  private renderMessage(report: CleanupReport | null): void {
    if (!report) {
      if (this.readError === null) {
        this.showLoading();
        return;
      }
      const reason = escapeTags(oneLine(shortReason(this.readError)));
      // The reason is what's worth reading, so it gets lines of its own to wrap on.
      this.showMessage(`${t.red("Couldn't read disk usage. Trying again…")}\n${t.comment(reason)}`, 4);
      return;
    }
    if (this.rows.length > 0) {
      this.messageBox.hide();
      return;
    }
    const query = this.filterBar.query().trim();
    const message = query ? `No matches for ${t.fg(escapeTags(query))}` : 'Nothing takes up disk space here';
    this.showMessage(t.comment(`  ${message}`));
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
}

/** How far down the tree a row sits. */
function levelOf(row: TreeRow): number {
  if (isHeader(row)) return row.type === 'group' ? 0 : 1;
  return row.depth;
}

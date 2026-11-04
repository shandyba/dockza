import type blessed from 'neo-blessed';
import { startContainer } from '@docker/containers';
import type { ContainerInfo, ContainerStats, DeleteWorld } from '@models/docker';
import type { Location, PanelLoc, ResourceRef } from '@models/nav';
import { t } from '@theme';
import { containerFilterFields, filterItems } from '@utils/filter';
import { removalOf } from '@utils/deletion';
import { errorMessage, escapeTags } from '@utils/format';
import { Marks } from '@utils/marks';
import { containerRef } from '@utils/nav-history';
import { isActive } from '@utils/status';
import { openExternalShell } from '@utils/external-terminal';
import { ContainerList } from '@ui/containers/container-list';
import type { RowStats } from '@ui/containers/container-list';
import { ContainerDetail } from '@ui/containers/container-detail';
import { ActionRunner } from '@ui/action-runner';
import { ConfirmDialog, type ActionDialog } from '@ui/containers/confirm-dialog';
import { containerCleanupDialog, removalDialog } from '@ui/delete-dialogs';
import {
  containerKillDialog,
  containerRestartDialog,
  containerStopDialog,
} from '@ui/containers/container-actions';
import { LogViewer } from '@ui/containers/log-viewer';
import { FilterBar } from '@ui/filter-bar';
import { filteredHints, markedHints, type FooterHints } from '@ui/footer';
import { bindMarkKeys, createMarksBox, drawMarksBox } from '@ui/mark-keys';
import type { TabNav, ViewTab } from '@ui/view-tab';
import type { Dims, RunMutation } from '@ui/widgets';

type Handler = () => void;
type MessageHandler = (message: string) => void;

export class ContainersTab implements ViewTab {
  readonly view = 'containers' as const;
  private screen: blessed.Widgets.Screen;
  private containerList: ContainerList;
  private containerDetail: ContainerDetail;
  private confirmDialog: ConfirmDialog;
  private runner: ActionRunner;
  private marksBox: blessed.Widgets.BoxElement;
  private logViewer: LogViewer;
  private filterBar: FilterBar;

  private containers: ContainerInfo[] = [];
  /** What the filter lets through, row for row with the list; `selectedIndex` indexes it. */
  private shown: ContainerInfo[] = [];
  private selectedIndex = 0;
  private active = false;
  private statsCache = new Map<string, ContainerStats>();
  /** Container IDs. */
  private readonly marks = new Marks();
  /** Everything App lists, joined: what a deletion looks at to know what else it touches. */
  private world: DeleteWorld = { containers: [], images: [], volumes: [], networks: [] };

  private contextHandlers: Handler[] = [];
  private errorHandlers: MessageHandler[] = [];
  private infoHandlers: MessageHandler[] = [];

  private readonly handleEnter = () => {
    if (!this.active || this.isOverlayOpen()) return;
    const c = this.containerList.getSelected();
    if (c) this.nav.open({ kind: 'detail', ref: containerRef(c) });
  };

  private readonly handleL = () => {
    if (!this.active || this.isModalOpen()) return;
    const c = this.getActionTarget();
    if (c) this.nav.open({ kind: 'logs', ref: containerRef(c) });
  };

  private confirmAndRun(dialog: ActionDialog): void {
    this.closeDetailForAction();
    this.runner.confirm(dialog);
  }

  private readonly handleS = () => {
    if (!this.active || this.isModalOpen()) return;
    const c = this.getActionTarget();
    if (!c || !isActive(c.status)) return;
    this.confirmAndRun(containerStopDialog(c, this.world));
  };

  private readonly handleR = () => {
    if (!this.active || this.isModalOpen()) return;
    const c = this.getActionTarget();
    if (!c || !isActive(c.status)) return;
    this.confirmAndRun(containerRestartDialog(c));
  };

  private readonly handleK = () => {
    if (!this.active || this.isModalOpen()) return;
    const c = this.getActionTarget();
    if (!c || !isActive(c.status)) return;
    this.confirmAndRun(containerKillDialog(c));
  };

  private readonly handleShiftS = () => {
    if (!this.active || this.isModalOpen()) return;
    const c = this.getActionTarget();
    if (!c) {
      this.emitError('No container selected');
      return;
    }
    if (isActive(c.status)) {
      this.emitError(`${c.name} is already ${c.status}`);
      return;
    }
    if (c.status !== 'exited' && c.status !== 'created') {
      this.emitError(`Cannot start ${c.name}: status is ${c.status}`);
      return;
    }
    this.closeDetailForAction();
    this.runner.run(() => startContainer(c.id));
  };

  private readonly handleD = () => {
    if (!this.active || this.isModalOpen()) return;
    // A detail is about its one subject; the marks are the list's.
    if (!this.containerDetail.isVisible() && this.marks.size > 0) {
      this.removeMarked();
      return;
    }
    const c = this.getActionTarget();
    if (!c) {
      this.infoHandlers.forEach((h) => h('Nothing to delete'));
      return;
    }
    this.runner.offer(removalDialog(removalOf([c]), this.world), () => this.closeDetailForAction());
  };

  private readonly handleShiftD = () => {
    // Clean-up is about the list; over a panel, that's not what's on screen.
    if (!this.active || this.isOverlayOpen()) return;
    this.runner.confirm(containerCleanupDialog(this.shown, this.filterBar.isActive()));
  };

  private readonly handleX = () => {
    if (!this.active || this.isModalOpen()) return;
    const c = this.getActionTarget();
    if (!c || c.status !== 'running') {
      if (c) this.emitError(`Cannot exec into ${c.name}: container is not running`);
      return;
    }
    this.closeDetailForAction();

    const result = openExternalShell(c.id);
    if (!result.ok) {
      this.emitError(result.error ?? `Failed to open external terminal for ${c.name}`);
    }
    this.screen.render();
  };

  constructor(
    screen: blessed.Widgets.Screen,
    dims: Dims,
    private readonly runMutation: RunMutation,
    private readonly nav: TabNav,
  ) {
    this.screen = screen;

    this.containerList = new ContainerList(screen, dims);
    this.containerDetail = new ContainerDetail(screen, dims);
    this.confirmDialog = new ConfirmDialog(screen);
    this.runner = new ActionRunner({
      dialog: this.confirmDialog,
      runMutation: this.runMutation,
      refocus: () => {
        this.containerList.focus();
        this.screen.render();
      },
      info: (msg) => this.infoHandlers.forEach((h) => h(msg)),
      error: (msg) => this.emitError(msg),
    });
    this.logViewer = new LogViewer(screen, dims);
    // After the list, so it draws over its top border.
    this.marksBox = createMarksBox(this.containerList.list.parent as blessed.Widgets.Node);
    bindMarkKeys(this.containerList.list, {
      toggle: () => this.toggleMark(),
      toggleAll: () => this.setMarks(() => this.marks.toggleAll(this.shown.map((c) => c.id))),
      filterActive: () => this.filterBar.isActive(),
      clear: () => {
        if (this.marks.size > 0) this.setMarks(() => this.marks.clear());
      },
    });
    this.filterBar = new FilterBar(screen, this.containerList.list);

    this.containerList.on('select', (container) => {
      const idx = this.shown.findIndex((c) => c.id === container.id);
      if (idx >= 0) this.selectedIndex = idx;
    });

    this.filterBar.on('change', () => {
      this.renderList();
      this.emitContext();
    });
    this.filterBar.on('state', () => this.emitContext());

    this.containerList.on('navigate', () => this.emitContext());

    this.containerDetail.on('close-request', () => this.nav.open(null));
    this.containerDetail.on('goto', (ref) => this.nav.follow(ref));
    this.containerDetail.on('section', () => this.emitContext());
    this.containerDetail.on('info', (msg) => this.infoHandlers.forEach((h) => h(msg)));
    this.containerDetail.on('error', (msg) => this.emitError(msg));

    this.logViewer.on('close-request', () => this.nav.open(null));
    this.logViewer.on('detail-request', () => {
      const ref = this.openPanel()?.ref;
      if (ref) this.nav.open({ kind: 'detail', ref });
    });
    this.logViewer.on('follow-change', () => this.emitContext());

    this.containerList.hide();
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
    this.containerList.show();
    this.containerList.focus();

    this.screen.key(['enter'], this.handleEnter);
    this.screen.key(['l'], this.handleL);
    this.screen.key(['s'], this.handleS);
    this.screen.key(['r'], this.handleR);
    this.screen.key(['k'], this.handleK);
    this.screen.key(['S-s'], this.handleShiftS);
    this.screen.key(['d'], this.handleD);
    this.screen.key(['S-d'], this.handleShiftD);
    this.screen.key(['x'], this.handleX);

    this.emitContext();
  }

  hide(): void {
    if (!this.active) return;
    this.active = false;
    this.filterBar.stop();
    this.containerList.hide();
    this.containerDetail.hide();
    this.logViewer.hide();
    this.confirmDialog.hide();

    this.screen.removeKey('enter', this.handleEnter);
    this.screen.removeKey('l', this.handleL);
    this.screen.removeKey('s', this.handleS);
    this.screen.removeKey('r', this.handleR);
    this.screen.removeKey('k', this.handleK);
    this.screen.removeKey('S-s', this.handleShiftS);
    this.screen.removeKey('d', this.handleD);
    this.screen.removeKey('S-d', this.handleShiftD);
    this.screen.removeKey('x', this.handleX);
  }

  showLoading(): void {
    this.containerList.showLoading();
  }

  isOverlayOpen(): boolean {
    return this.isModalOpen() || this.containerDetail.isVisible();
  }

  isInert(): boolean {
    return this.confirmDialog.isVisible() || this.filterBar.isEditing();
  }

  getSelected(): ContainerInfo | null {
    return this.containerList.getSelected();
  }

  location(): Location {
    const selected = this.containerList.getSelected();
    const loc: Location = { view: this.view, ...(selected ? { selection: selected.id } : {}) };
    const panel = this.openPanel();
    return panel ? { ...loc, panel } : loc;
  }

  restore(loc: Location): boolean {
    const panel = loc.panel;
    const rowId = panel?.ref.id ?? loc.selection;
    if (rowId !== undefined) this.selectRow(rowId);

    const target = panel ? this.containers.find((c) => c.id === panel.ref.id) : undefined;
    if (!panel || !target) {
      this.closePanels();
      return !panel;
    }

    if (panel.kind === 'detail') {
      this.logViewer.hide();
      if (this.containerDetail.getContainerId() !== target.id || !this.containerDetail.isVisible()) {
        this.containerDetail.show(target, this.statsCache.get(target.id));
      }
      this.containerDetail.setFocus(panel.focus);
    } else {
      this.containerDetail.hide();
      if (this.logViewer.getContainerId() !== target.id) this.logViewer.show(target);
    }
    this.emitContext();
    this.screen.render();
    return true;
  }

  has(ref: ResourceRef): boolean {
    return ref.kind === 'container' && this.containers.some((c) => c.id === ref.id);
  }

  footerContext(): FooterHints {
    if (this.filterBar.isEditing()) return 'filter';
    if (this.logViewer.isVisible()) return 'log';
    if (this.containerDetail.isVisible()) return this.containerDetail.focusedHints() ?? 'detail';
    const c = this.containerList.getSelected();
    const context = !c
      ? 'containers-empty'
      : isActive(c.status)
        ? 'containers-running'
        : 'containers-stopped';
    const filtered = this.filterBar.isActive();
    const hints = filtered ? filteredHints(context) : context;
    return this.marks.size > 0 ? markedHints(hints, this.marks.size, filtered) : hints;
  }

  cleanup(): void {
    this.logViewer.hide();
    this.containerDetail.hide();
    this.confirmDialog.hide();
  }

  refreshListStats(): void {
    this.renderList();
  }

  /** Re-render the current dataset (useful after terminal resize). */
  redraw(): void {
    this.setData(this.containers);
  }

  setData(containers: ContainerInfo[]): void {
    this.containers = containers;
    this.marks.retain(containers.map((c) => c.id));
    this.renderList();

    if (this.containerDetail.isVisible()) {
      const detailId = this.containerDetail.getContainerId();
      const updated = containers.find((c) => c.id === detailId);
      if (updated) {
        this.containerDetail.update(updated, this.statsCache.get(updated.id));
      } else {
        // Gone under the panel: close it directly. Not a step the user took, so no history entry.
        this.containerDetail.hide();
        this.containerList.focus();
      }
    }

    this.emitContext();
  }

  setWorld(world: DeleteWorld): void {
    this.world = world;
  }

  updateStats(id: string, stats: ContainerStats): void {
    this.statsCache.set(id, stats);

    if (this.containerDetail.isVisible() && this.containerDetail.getContainerId() === id) {
      const container = this.containers.find((c) => c.id === id);
      if (container) this.containerDetail.update(container, stats);
    }
  }

  private isModalOpen(): boolean {
    return this.isInert() || this.logViewer.isVisible();
  }

  /** The rows the filter lets through, the cursor on the same container (or the top when it's gone). */
  private renderList(): void {
    const cursorId = this.containerList.getSelected()?.id ?? this.shown[this.selectedIndex]?.id;
    const query = this.filterBar.query();
    this.shown = filterItems(this.containers, query, containerFilterFields);

    if (cursorId) {
      const newIdx = this.shown.findIndex((c) => c.id === cursorId);
      this.selectedIndex = newIdx >= 0 ? newIdx : 0;
    }
    this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.shown.length - 1));

    const listStats = new Map<string, RowStats>();
    for (const c of this.shown) {
      const s = this.statsCache.get(c.id);
      if (s) listStats.set(c.id, { cpuPercent: s.cpuPercent, memPercent: s.memPercent });
    }

    const empty =
      this.containers.length === 0 ? 'No containers' : `No matches for ${t.fg(escapeTags(query.trim()))}`;
    const targetIdx = this.selectedIndex;
    this.containerList.setData(this.shown, listStats, empty, (id) => this.marks.has(id));
    this.containerList.list.select(targetIdx);
    this.filterBar.setCount(this.shown.length, this.containers.length);
    drawMarksBox(this.marksBox, this.marks.size);
  }

  /** Marks or unmarks the row under the cursor, then moves down: a run of rows is a run of Spaces. */
  private toggleMark(): void {
    const c = this.containerList.getSelected();
    if (!c) return;
    this.containerList.list.down(1);
    this.setMarks(() => this.marks.toggle(c.id));
  }

  private setMarks(change: () => void): void {
    change();
    this.renderList();
    this.emitContext();
    this.screen.render();
  }

  /** `d` with rows marked: all of them, hidden by the filter or not, but for those that can't go. */
  private removeMarked(): void {
    const marked = this.containers.filter((c) => this.marks.has(c.id));
    if (marked.length === 0) return;
    const shown = new Set(this.shown.map((c) => `c:${c.id}`));
    this.runner.offer(removalDialog(removalOf(marked), this.world, (key) => !shown.has(key)));
  }

  private openPanel(): PanelLoc | undefined {
    const byId = (id: string | null): ResourceRef | null => {
      const c = this.containers.find((x) => x.id === id);
      return c ? containerRef(c) : id ? { kind: 'container', id } : null;
    };
    if (this.containerDetail.isVisible()) {
      const ref = byId(this.containerDetail.getContainerId());
      const focus = this.containerDetail.getFocus();
      if (ref) return focus ? { kind: 'detail', ref, focus } : { kind: 'detail', ref };
    }
    if (this.logViewer.isVisible()) {
      const ref = byId(this.logViewer.getContainerId());
      if (ref) return { kind: 'logs', ref };
    }
    return undefined;
  }

  /** A row the filter hides is still where history or a link points: the filter makes way. */
  private selectRow(id: string): void {
    const hidden = !this.shown.some((c) => c.id === id) && this.containers.some((c) => c.id === id);
    if (hidden) this.filterBar.clear();
    const idx = this.shown.findIndex((c) => c.id === id);
    if (idx < 0) return;
    this.selectedIndex = idx;
    this.containerList.list.select(idx);
  }

  private closePanels(): void {
    this.containerDetail.hide();
    this.logViewer.hide();
    this.containerList.focus();
    this.emitContext();
    this.screen.render();
  }

  /** Container targeted by list/detail actions (detail takes precedence when open). */
  private getActionTarget(): ContainerInfo | null {
    if (this.containerDetail.isVisible()) {
      const id = this.containerDetail.getContainerId();
      if (id) return this.containers.find((c) => c.id === id) ?? null;
    }
    return this.containerList.getSelected();
  }

  /** An action that leaves the detail panel (confirm, start, shell) closes it: a history step like Esc. */
  private closeDetailForAction(): void {
    if (this.containerDetail.isVisible()) this.nav.open(null);
  }

  private emitContext(): void {
    this.contextHandlers.forEach((h) => h());
  }

  private emitError(err: unknown): void {
    const msg = errorMessage(err);
    this.errorHandlers.forEach((h) => h(msg));
  }
}

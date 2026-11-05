import blessed from 'neo-blessed';
import type { ContainerInfo, ContainerStats } from '@models/docker';
import { t } from '@theme';
import { containerFilterFields, matchesQuery } from '@utils/filter';
import { escapeTags, padEnd, truncate } from '@utils/format';
import { formatFirst } from '@utils/list-cells';
import { shownImage } from '@utils/outdated';
import { formatPort } from '@utils/ports';
import { formatCpuCell, formatMemCell, isActive, statusDot } from '@utils/status';
import { NO_STACK, type Stack } from '@utils/stacks';
import {
  createCenteredMessage,
  createHeaderBar,
  createListWidget,
  listSelected,
  type Dims,
} from '@ui/widgets';

/** Columns a service row is pushed right of its stack header, so nesting reads at a glance. */
const NEST_STEP = 3;

/** Width of a stack's `▣ ` marker — the offset from its gutter to the stack name. */
const GLYPH_W = 2;

export interface ColumnSpec {
  totalWidth: number;
  /** Gutter before a stack header: ` ▾ `. */
  indentW: number;
  /** Gutter before a service row: the stack gutter plus the nesting step (`   ├─ `). */
  childIndentW: number;
  nameW: number;
  imageW: number;
  statusW: number;
  cpuW: number;
  memW: number;
  portsW: number;
  showCpu: boolean;
  showMem: boolean;
  showPorts: boolean;
}

export function computeColumns(width: number): ColumnSpec {
  const indentW = 3;
  const childIndentW = indentW + NEST_STEP;
  const statusW = 16;
  const cpuW = 8;
  const memW = 8;
  const portsW = 22;

  const showPorts = width >= 90;
  const showMem = width >= 70;
  const showCpu = width >= 55;

  const fixedAfterIndent = statusW + (showCpu ? cpuW : 0) + (showMem ? memW : 0) + (showPorts ? portsW : 0);
  // Both name and image are measured from the end of the *stack* gutter. A service row starts
  // `NEST_STEP` columns later and takes those columns back out of its image cell, so either
  // kind of row ends in the same place and STATE stays aligned down the tree.
  const flex = Math.max(18, width - indentW - fixedAfterIndent);
  const nameW = Math.max(10, Math.floor(flex * 0.55));
  const imageW = Math.max(8, flex - nameW);

  return {
    totalWidth: width,
    indentW,
    childIndentW,
    nameW,
    imageW,
    statusW,
    cpuW,
    memW,
    portsW: showPorts ? portsW : 0,
    showCpu,
    showMem,
    showPorts,
  };
}

interface StackHeaderRow {
  kind: 'stack-header';
  stackId: string;
  stack: Stack;
  expanded: boolean;
  /** The services the filter lets through: all of them, unless it narrowed this stack. */
  services: ContainerInfo[];
}

interface ServiceRow {
  kind: 'service';
  stackId: string;
  container: ContainerInfo;
  /** Last service under its stack — draws the `└` elbow that closes the branch. */
  last: boolean;
}

type Row = StackHeaderRow | ServiceRow;

export type StackTreeSelection =
  | { kind: 'stack'; stack: Stack; expanded: boolean }
  | { kind: 'service'; container: ContainerInfo; stackId: string }
  | null;

type NavigateHandler = (sel: StackTreeSelection) => void;

export class StackTree {
  private wrapper: blessed.Widgets.BoxElement;
  private header: blessed.Widgets.BoxElement;
  readonly list: blessed.Widgets.ListElement;
  private messageBox: blessed.Widgets.BoxElement;

  private stacks: Stack[] = [];
  private statsCache = new Map<string, ContainerStats>();
  private rows: Row[] = [];

  private expanded = new Set<string>();
  private seenStacks = new Set<string>();
  private filter = '';
  /** Services the filter lets through (a matching stack lets all of its own through). */
  private matched = 0;
  private updating = false;
  /** How a row draws its mark: none, its own, or faint for one its marked stack covers. */
  private markOf: (key: string, stackId: string) => 'own' | 'covered' | null = () => null;

  private navigateHandlers: NavigateHandler[] = [];

  constructor(parent: blessed.Widgets.Screen | blessed.Widgets.BoxElement, dims: Dims) {
    this.wrapper = blessed.box({
      parent,
      top: dims.top,
      left: dims.left,
      width: dims.width,
      height: dims.height,
    });

    this.header = createHeaderBar(this.wrapper);
    this.list = createListWidget(this.wrapper);
    this.messageBox = createCenteredMessage(this.wrapper);

    this.list.on('select item', (_item: unknown, index: number) => {
      if (this.updating) return;
      this.emitNavigate(index);
    });
  }

  on(event: 'navigate', handler: NavigateHandler): void {
    if (event === 'navigate') this.navigateHandlers.push(handler);
  }

  show(): void {
    this.wrapper.show();
  }

  hide(): void {
    this.wrapper.hide();
  }

  focus(): void {
    this.list.focus();
  }

  showLoading(): void {
    this.messageBox.setContent(t.dim('  Loading…'));
    this.messageBox.show();
  }

  setData(stacks: Stack[], statsCache: Map<string, ContainerStats>): void {
    // Auto-expand live stacks the first time we see them (e.g. on startup).
    for (const s of stacks) {
      if (!this.seenStacks.has(s.id)) {
        this.seenStacks.add(s.id);
        if (s.isLive) this.expanded.add(s.id);
      }
    }

    this.stacks = stacks;
    this.statsCache = statsCache;
    this.rebuild({ preserveSelection: true });
  }

  /** Narrows the tree; the selected row stays selected while it still matches, else the top one. */
  setFilter(q: string): void {
    this.filter = q;
    this.rebuild({ preserveSelection: true });
  }

  /** How rows learn they are marked. The marks are the tab's. */
  setMarkOf(markOf: (key: string, stackId: string) => 'own' | 'covered' | null): void {
    this.markOf = markOf;
  }

  /**
   * What `a` marks: each stack shown whole, by its header. A stack the filter narrowed marks only the
   * services shown, or `d` would take ones hidden. `(no stack)` isn't a project: its services are
   * marked one by one, and only while they show.
   */
  markableKeys(): string[] {
    return this.rows.flatMap((r) => {
      if (r.kind !== 'stack-header') return [];
      const whole = r.services.length === r.stack.services.length;
      if (whole && r.stackId !== NO_STACK) return [`s:${r.stackId}`];
      return r.expanded ? r.services.map((c) => `c:${c.id}`) : [];
    });
  }

  /** The stacks shown whole, for what acts on a stack only if all of it shows. */
  wholeStacks(): Stack[] {
    return this.rows.flatMap((r) =>
      r.kind === 'stack-header' && r.stackId !== NO_STACK && r.services.length === r.stack.services.length
        ? [r.stack]
        : [],
    );
  }

  /** Services shown against all services, for the filter's `N of M`. */
  matchCount(): { shown: number; total: number } {
    return { shown: this.matched, total: this.stacks.reduce((n, s) => n + s.services.length, 0) };
  }

  /**
   * Whether the filter is what keeps `key` off the tree: its row isn't shown, and with no filter it
   * would be (a container in a collapsed stack only ever shows as its stack's header).
   */
  hiddenByFilter(key: string): boolean {
    if (this.filter.trim() === '' || this.rows.some((r) => this.rowKey(r) === key)) return false;
    if (key.startsWith('s:')) return this.stacks.some((s) => `s:${s.id}` === key);
    const id = key.slice(2);
    const stack = this.stacks.find((s) => s.services.some((c) => c.id === id));
    if (!stack) return false;
    const headerShown = this.rows.some((r) => r.kind === 'stack-header' && r.stackId === stack.id);
    return this.expanded.has(stack.id) || !headerShown;
  }

  expandSelected(): void {
    const sel = this.rows[listSelected(this.list)];
    if (!sel) return;
    if (sel.kind === 'stack-header' && !this.expanded.has(sel.stackId)) {
      this.expanded.add(sel.stackId);
      this.rebuild({ preserveSelection: true });
    }
  }

  collapseSelected(): void {
    const idx = listSelected(this.list);
    const sel = this.rows[idx];
    if (!sel) return;
    if (sel.kind === 'stack-header' && this.expanded.has(sel.stackId)) {
      this.expanded.delete(sel.stackId);
      this.rebuild({ preserveSelection: true });
      return;
    }
    if (sel.kind === 'service') {
      const headerIdx = this.rows.findIndex((r) => r.kind === 'stack-header' && r.stackId === sel.stackId);
      if (headerIdx >= 0) {
        this.updating = true;
        this.list.select(headerIdx);
        this.updating = false;
        this.emitNavigate(headerIdx);
      }
    }
  }

  jumpToStack(stackId: string, expand = true): void {
    if (expand) this.expanded.add(stackId);
    this.rebuild({ preserveSelection: false });
    const idx = this.rows.findIndex((r) => r.kind === 'stack-header' && r.stackId === stackId);
    if (idx >= 0) {
      this.updating = true;
      this.list.select(idx);
      this.updating = false;
      this.emitNavigate(idx);
    }
  }

  getSelected(): StackTreeSelection {
    const idx = listSelected(this.list);
    return this.rowToSelection(this.rows[idx]);
  }

  /** The selected row's key: `s:<stack id>` or `c:<container id>`. */
  selectionKey(): string | null {
    return this.currentSelectionKey();
  }

  /**
   * Selects the row with `key` without expanding or collapsing anything. A container hidden in a
   * collapsed (or filtered) stack falls back to its stack's header. False when neither is shown.
   */
  selectKey(key: string): boolean {
    let idx = this.rows.findIndex((r) => this.rowKey(r) === key);
    if (idx < 0 && key.startsWith('c:')) {
      const id = key.slice(2);
      const stack = this.stacks.find((s) => s.services.some((c) => c.id === id));
      if (stack) idx = this.rows.findIndex((r) => r.kind === 'stack-header' && r.stackId === stack.id);
    }
    if (idx < 0) return false;
    this.updating = true;
    this.list.select(idx);
    this.updating = false;
    this.emitNavigate(idx);
    return true;
  }

  /** Re-render the current dataset (call after terminal resize). */
  redraw(): void {
    this.rebuild({ preserveSelection: true });
  }

  private rebuild({ preserveSelection }: { preserveSelection: boolean }): void {
    const prevKey = preserveSelection ? this.currentSelectionKey() : null;

    this.messageBox.hide();
    this.rows = this.flatten();

    const width = Math.max(20, Number(this.list.width) - 2);
    const cols = computeColumns(width);

    this.renderHeader(cols);

    const items = this.rows.map((r) => this.renderRow(r, cols));
    this.updating = true;
    this.list.setItems(items as unknown as blessed.Widgets.BlessedElement[]);

    let target = 0;
    if (prevKey) {
      const found = this.rows.findIndex((r) => this.rowKey(r) === prevKey);
      if (found >= 0) target = found;
    }
    target = Math.min(target, Math.max(0, this.rows.length - 1));
    this.list.select(target);
    this.updating = false;

    if (this.rows.length === 0) {
      const query = this.filter.trim();
      const msg = query ? `  No matches for ${t.fg(escapeTags(query))}` : '  No stacks';
      this.messageBox.setContent(t.dim(msg));
      this.messageBox.show();
    }

    this.emitNavigate(target);
  }

  private flatten(): Row[] {
    const out: Row[] = [];
    const filtering = this.filter.trim() !== '';
    this.matched = 0;

    for (const s of this.stacks) {
      let services = s.services;
      const stackMatches = matchesQuery(this.filter, [s.id]);

      // A stack that matches shows as it is; one that doesn't shows only its matching services.
      if (!stackMatches) {
        services = s.services.filter((c) => matchesQuery(this.filter, containerFilterFields(c)));
        if (services.length === 0) continue;
      }
      this.matched += services.length;

      const expanded = this.expanded.has(s.id) || (filtering && !stackMatches);
      out.push({
        kind: 'stack-header',
        stackId: s.id,
        stack: s,
        expanded,
        services,
      });

      if (expanded) {
        services.forEach((c, i) => {
          out.push({ kind: 'service', stackId: s.id, container: c, last: i === services.length - 1 });
        });
      }
    }

    return out;
  }

  private renderHeader(cols: ColumnSpec): void {
    // The list draws its rows inside a border, one column right of this bar; the extra
    // leading column plus the stack glyph's width park `STACK · SERVICE` over the names.
    const indent = padEnd('', 1 + cols.indentW + GLYPH_W);
    const name = padEnd(t.dim('STACK · SERVICE'), cols.nameW + cols.imageW + 1 - GLYPH_W);
    const status = padEnd(t.dim('STATE'), cols.statusW);
    const cpu = cols.showCpu ? padEnd(t.dim('CPU'), cols.cpuW) : '';
    const mem = cols.showMem ? padEnd(t.dim('MEM'), cols.memW) : '';
    const ports = cols.showPorts ? t.dim('PORTS') : '';
    this.header.setContent(`${indent}${name}${status}${cpu}${mem}${ports}`);
  }

  private renderRow(row: Row, cols: ColumnSpec): string {
    return row.kind === 'stack-header' ? this.renderStackHeader(row, cols) : this.renderService(row, cols);
  }

  private renderStackHeader(row: StackHeaderRow, cols: ColumnSpec): string {
    const caret = row.expanded ? t.accent('▾') : t.accent('▸');
    const indent = padEnd(`${this.markGlyph(`s:${row.stackId}`, row.stackId)}${caret}`, cols.indentW);

    // Sits at the head of the branch its services hang from (see `renderService`).
    const glyph = t.accent('▣');
    const labelMax = cols.nameW + cols.imageW - 4;
    const name = truncate(row.stack.id, labelMax);
    const nameRender = row.stack.isLive ? `{bold}${t.fg(name)}{/bold}` : `{bold}${t.dim(name)}{/bold}`;

    const counts = row.stack.counts;
    const pills: string[] = [];
    if (counts.running > 0) pills.push(this.pill(`${counts.running} up`, t.green));
    if (counts.errored > 0) pills.push(this.pill(`${counts.errored} err`, t.red));
    if (counts.stopped > 0) pills.push(this.pill(`${counts.stopped} stop`, t.faint));

    const nameCol = padEnd(`${glyph} ${nameRender}  ${pills.join(' ')}`, cols.nameW + cols.imageW + 1);

    const stateLabel = row.stack.isLive ? t.aqua('live') : t.faint('—');
    const status = padEnd(stateLabel, cols.statusW);

    const cpu = cols.showCpu ? padEnd('', cols.cpuW) : '';
    const mem = cols.showMem ? padEnd('', cols.memW) : '';
    const ports = cols.showPorts ? '' : '';

    return `${indent}${nameCol}${status}${cpu}${mem}${ports}`;
  }

  private renderService(row: ServiceRow, cols: ColumnSpec): string {
    const c = row.container;
    // The elbow lands in the column the stack's `▣` occupies, so the branch visibly drops
    // out of its stack and every service name sits `NEST_STEP` columns deeper than it.
    const branch = t.faint(`${row.last ? '└' : '├'}─`);
    const mark = this.markGlyph(`c:${c.id}`, row.stackId);
    const indent = padEnd(`${mark}${' '.repeat(cols.indentW - 1)}${branch}`, cols.childIndentW);

    const dot = statusDot(c);
    const nameMax = Math.max(4, cols.nameW - 3);
    const name = truncate(c.name, nameMax);
    const nameStyled = isActive(c.status) ? t.fg(name) : t.dim(name);
    const nameCol = padEnd(`${dot} ${nameStyled}`, cols.nameW);

    // The deeper gutter is paid for out of the image column, not the name: service names are
    // what the eye scans, and image tags are the column that tolerates a tighter fit.
    const imageW = cols.imageW + 1 - NEST_STEP;
    // An orange ↑: a newer image carries the tag it was created from (the detail says which).
    const newer = c.outdated ? `${t.orange('↑')} ` : '';
    const imageMax = Math.max(4, imageW - 2 - (newer ? 2 : 0));
    const image = truncate(shownImage(c), imageMax);
    const imageCol = padEnd(`${newer}${t.dim(image)}`, imageW);

    const status = padEnd(this.colorStatus(c, shortStatus(c)), cols.statusW);

    const cpuVal = this.statsCache.get(c.id)?.cpuPercent;
    const memVal = this.statsCache.get(c.id)?.memPercent;

    const cpuCol = cols.showCpu ? padEnd(formatCpuCell(c, cpuVal), cols.cpuW) : '';
    const memCol = cols.showMem ? padEnd(formatMemCell(c, memVal), cols.memW) : '';

    // The cells before it take one column more than `computeColumns` counts (the name cell's `+ 1`),
    // and a row as wide as the item (the scrollbar takes a column) makes blessed wrap it at a space
    // near its end: `+N` would vanish onto a hidden second line. So the cell stops two columns short.
    const portsCol = cols.showPorts ? formatFirst(c.ports.map(formatPort), cols.portsW - 2, t.pink) : '';

    return `${indent}${nameCol}${imageCol}${status}${cpuCol}${memCol}${portsCol}`;
  }

  /** Column 0 of a row's gutter, which is otherwise blank. */
  private markGlyph(key: string, stackId: string): string {
    const mark = this.markOf(key, stackId);
    if (mark === 'own') return t.yellow('✓');
    return mark === 'covered' ? t.faint('✓') : ' ';
  }

  private pill(text: string, color: (s: string) => string): string {
    return `${t.faint('[')}${color(text)}${t.faint(']')}`;
  }

  private colorStatus(c: ContainerInfo, text: string): string {
    if (isActive(c.status)) return t.green(text);
    if ((c.status === 'exited' || c.status === 'dead') && c.exitCode !== 0) return t.red(text);
    return t.dim(text);
  }

  private currentSelectionKey(): string | null {
    return this.rowKey(this.rows[listSelected(this.list)]);
  }

  private rowKey(row: Row | undefined): string | null {
    if (!row) return null;
    return row.kind === 'stack-header' ? `s:${row.stackId}` : `c:${row.container.id}`;
  }

  private rowToSelection(row: Row | undefined): StackTreeSelection {
    if (!row) return null;
    if (row.kind === 'stack-header') {
      return { kind: 'stack', stack: row.stack, expanded: row.expanded };
    }
    return { kind: 'service', container: row.container, stackId: row.stackId };
  }

  private emitNavigate(idx: number): void {
    const sel = this.rowToSelection(this.rows[idx]);
    this.navigateHandlers.forEach((h) => h(sel));
  }
}

function shortRelative(s: string): string {
  if (/^a few seconds ago$/.test(s)) return 'now';
  const m = s.match(/^(an?|\d+)\s+(second|minute|hour|day|month|year)s?\s+ago$/);
  if (!m) return s;
  const num = m[1] === 'a' || m[1] === 'an' ? '1' : m[1];
  const unit = m[2];
  const suffix =
    unit === 'second'
      ? 's'
      : unit === 'minute'
        ? 'm'
        : unit === 'hour'
          ? 'h'
          : unit === 'day'
            ? 'd'
            : unit === 'month'
              ? 'mo'
              : 'y';
  return `${num}${suffix}`;
}

function shortStatus(c: ContainerInfo): string {
  switch (c.status) {
    case 'running':
      return `RUN ${c.uptime}`;
    case 'paused':
      return 'PAUSED';
    case 'restarting':
      return 'RESTARTING';
    case 'exited':
      return c.exitCode === 0 ? `EXIT 0 · ${shortRelative(c.uptime)}` : `EXIT ${c.exitCode}`;
    case 'dead':
      return c.exitCode !== 0 ? `DEAD ${c.exitCode}` : 'DEAD';
    case 'created':
      return 'NEW';
    case 'removing':
      return 'RMV';
  }
}

import blessed from 'neo-blessed';
import type { ViewId } from '@models/nav';
import { C, t } from '@theme';
import type { Stack } from '@utils/stacks';
import { padEnd, truncate, visualLength } from '@utils/format';

export interface ViewCounts {
  stacks: number;
  containers: number;
  images: number;
  volumes: number;
  networks: number;
  /** What could be reclaimed, as a size: this one's about bytes, not rows. */
  cleanup: string;
}

interface ViewSpec {
  id: ViewId;
  label: string;
  icon: string;
  key: string;
}

const VIEWS: ViewSpec[] = [
  { id: 'stacks', label: 'Stacks', icon: '◰', key: '1' },
  { id: 'containers', label: 'Containers', icon: '◧', key: '2' },
  { id: 'images', label: 'Images', icon: '◩', key: '3' },
  { id: 'volumes', label: 'Volumes', icon: '◪', key: '4' },
  { id: 'networks', label: 'Networks', icon: '◫', key: '5' },
];

/** Not a kind of docker object, so not one of the views above: it has its own section, under the stacks. */
const CLEANUP: ViewSpec = { id: 'cleanup', label: 'Cleanup', icon: '◨', key: '0' };

const MAX_STACKS = 10;
/** The rows that aren't stacks: headings, gaps and views above them; a gap, a heading and Cleanup below. */
const ROWS_AROUND_STACKS = VIEWS.length + 6;
const ACTIVE_EDGE = `{${C.accent}-fg}▌{/}`;

export const RAIL_WIDTH = 28;

type ViewChangeHandler = (id: ViewId) => void;
type StackJumpHandler = (stackId: string) => void;

/** A row of the rail that can be clicked, and that Tab stops on. */
export type RailStop = { kind: 'view'; view: ViewId } | { kind: 'stack'; stackId: string };

type ClickableLine = RailStop & { row: number };

export class SideRail {
  readonly box: blessed.Widgets.BoxElement;

  private activeView: ViewId = 'stacks';
  /** The stack row we're stopped on. Null is the active view's own row. */
  private activeStack: string | null = null;
  private counts: ViewCounts = { stacks: 0, containers: 0, images: 0, volumes: 0, networks: 0, cleanup: '—' };
  private stacks: Stack[] = [];
  private clickable: ClickableLine[] = [];

  private viewChangeHandlers: ViewChangeHandler[] = [];
  private stackJumpHandlers: StackJumpHandler[] = [];

  constructor(screen: blessed.Widgets.Screen) {
    this.box = blessed.box({
      parent: screen,
      top: 1,
      left: 0,
      width: RAIL_WIDTH,
      height: '100%-2',
      tags: true,
      mouse: true,
      style: { bg: C.bg, fg: C.fg },
    });

    this.box.on('click', (data: { y: number }) => {
      const top = Number(this.box.atop ?? 1);
      const relRow = data.y - top;
      const hit = this.clickable.find((c) => c.row === relRow);
      if (!hit) return;
      if (hit.kind === 'view') this.viewChangeHandlers.forEach((h) => h(hit.view));
      else this.stackJumpHandlers.forEach((h) => h(hit.stackId));
    });
  }

  on(event: 'view-change', handler: ViewChangeHandler): void;
  on(event: 'stack-jump', handler: StackJumpHandler): void;
  on(event: 'view-change' | 'stack-jump', handler: ViewChangeHandler | StackJumpHandler): void {
    if (event === 'view-change') this.viewChangeHandlers.push(handler as ViewChangeHandler);
    else if (event === 'stack-jump') this.stackJumpHandlers.push(handler as StackJumpHandler);
  }

  setActiveView(id: ViewId): void {
    this.activeView = id;
    // A stack stop survives what happens inside the Stacks view (a panel opening and closing).
    if (id !== 'stacks') this.activeStack = null;
    this.render();
  }

  setActiveStack(stackId: string | null): void {
    this.activeStack = stackId;
    this.render();
  }

  /** The cursor is now in this stack, in the tree: a stack stop goes with it. No stop, nothing to move. */
  followStack(stackId: string | null): void {
    if (this.activeStack === null || stackId === null || stackId === this.activeStack) return;
    this.setActiveStack(stackId);
  }

  /** Where Tab goes: the next row down the rail (up, with -1) that can be clicked, wrapping around. */
  nextStop(dir: 1 | -1): RailStop {
    const stops = this.clickable;
    const here = stops.findIndex((s) =>
      s.kind === 'stack' ? s.stackId === this.activeStack : !this.activeStack && s.view === this.activeView,
    );
    return stops[(here + dir + stops.length) % stops.length];
  }

  setCounts(counts: ViewCounts): void {
    this.counts = counts;
    this.render();
  }

  setStacks(stacks: Stack[]): void {
    this.stacks = stacks;
    this.render();
  }

  /** Every view the rail lists, with the key that jumps to it. */
  getViews(): ViewSpec[] {
    return [...VIEWS, CLEANUP];
  }

  render(): void {
    const lines: string[] = [];
    this.clickable = [];
    const shown = this.shownStacks();
    // Its stack has left the rail (it's gone, or there's no room for it now): back to the view's row.
    if (!shown.some((s) => s.id === this.activeStack)) this.activeStack = null;

    const pushView = (v: ViewSpec): void => {
      this.clickable.push({ row: lines.length, kind: 'view', view: v.id });
      lines.push(this.renderViewRow(v));
    };

    lines.push(t.dim(' VIEW'));
    VIEWS.forEach((v) => pushView(v));

    lines.push('');
    lines.push(t.dim(' STACKS'));
    for (const sl of this.renderStacks(shown)) {
      const idx = lines.length;
      lines.push(sl.text);
      if (sl.stackId) this.clickable.push({ row: idx, kind: 'stack', stackId: sl.stackId });
    }

    lines.push('');
    lines.push(t.dim(' MISC'));
    pushView(CLEANUP);

    this.box.setContent(lines.join('\n'));
  }

  private renderViewRow(v: ViewSpec): string {
    const count = String(this.counts[v.id]);
    const isActive = this.activeStack === null && this.activeView === v.id;
    const labelWidth = RAIL_WIDTH - 7; // 2 indent + icon + space + count budget(3) + trailing
    const labelRaw = truncate(v.label, labelWidth);
    if (isActive) {
      const inner = ` ${t.accent(v.icon)} ${t.fg(labelRaw)}`;
      const right = t.dim(count);
      const padded = padEnd(`${ACTIVE_EDGE}${inner}`, RAIL_WIDTH - visualLength(right) - 1);
      return `${padded}${right} `;
    }
    const inner = `  ${t.dim(v.icon)} ${t.dim(labelRaw)}`;
    const right = t.faint(count);
    const padded = padEnd(inner, RAIL_WIDTH - visualLength(right) - 1);
    return `${padded}${right} `;
  }

  /**
   * The stacks that get a row: capped, and few enough that a long list on a short rail doesn't hide
   * Cleanup below it. Any left over share a "+N more" tail, which takes a row too.
   */
  private shownStacks(): Stack[] {
    const room = Number(this.box.height) - ROWS_AROUND_STACKS;
    if (this.stacks.length <= Math.min(MAX_STACKS, room)) return this.stacks;
    return this.stacks.slice(0, Math.max(0, Math.min(MAX_STACKS, room - 1)));
  }

  private renderStacks(shown: Stack[]): Array<{ text: string; stackId?: string }> {
    if (this.stacks.length === 0) {
      return [{ text: `  ${t.faint('(none)')}` }];
    }
    const lines: Array<{ text: string; stackId?: string }> = [];
    for (const s of shown) {
      const isActive = this.activeStack === s.id;
      const dot = s.isLive ? t.green('●') : t.faint('○');
      const labelMax = RAIL_WIDTH - 8;
      const name = truncate(s.id, labelMax);
      const nameStyled = s.isLive || isActive ? t.fg(name) : t.dim(name);
      const count = t.faint(String(s.services.length));
      const left = `${isActive ? `${ACTIVE_EDGE} ` : '  '}${dot} ${nameStyled}`;
      const padded = padEnd(left, RAIL_WIDTH - visualLength(count) - 1);
      lines.push({ text: `${padded}${count} `, stackId: s.id });
    }
    const overflow = this.stacks.length - shown.length;
    if (overflow > 0) {
      lines.push({ text: t.faint(`  +${overflow} more…`) });
    }
    return lines;
  }
}

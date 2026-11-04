import {
  CLEANUP_GROUPS,
  goingOf,
  type CleanupGroup,
  type CleanupReport,
  type CleanupRow,
} from '@utils/cleanup';
import { NOTHING_GOING, reclaim, type Going, type Reclaim } from '@utils/disk-usage';
import { matchesQuery } from '@utils/filter';

export type MarkState = 'none' | 'some' | 'all';

/** A group's or a kind's row: what is under it, as one figure. */
export interface TreeHeader {
  type: 'group' | 'kind';
  /** `g:free`, `k:free:Images`: the cursor's and the expansion's hold on it. */
  id: string;
  group: CleanupGroup;
  label: string;
  /** Objects under it the filter shows. */
  count: number;
  expanded: boolean;
  /** Keys of what `Space` on it marks: those under it the filter shows, In use aside. */
  markable: string[];
  state: MarkState;
  marked: number;
  /** What the marked ones free together, when any are marked. */
  markedFreed?: Reclaim;
  /** What they free together; for In use, what they hold. */
  figure: Reclaim;
}

/** An object's row. */
export interface TreeObject {
  type: 'object';
  id: string;
  /** 1 for what sits directly under a group (the build cache), 2 under a kind. */
  depth: 1 | 2;
  row: CleanupRow;
  marked: boolean;
  failure?: string;
}

export type TreeRow = TreeHeader | TreeObject;

export const isHeader = (row: TreeRow): row is TreeHeader => row.type !== 'object';

export const GROUP_LABELS: Record<CleanupGroup, string> = {
  free: 'FREE TO DELETE',
  could: 'COULD BE DELETED',
  inUse: 'IN USE',
};

export const GROUP_NOTES: Record<CleanupGroup, string> = {
  free: 'nothing uses it, nothing will',
  could: 'recoverable, or your call',
  inUse: "can't go while something uses it",
};

export interface TreeState {
  /** IDs of the headers the user flipped: a group starts expanded, a kind collapsed. */
  flipped: ReadonlySet<string>;
  query: string;
  marked: (key: string) => boolean;
  failures: ReadonlyMap<string, string>;
}

/** Whether a header's rows show, ignoring the filter (which opens everything it matched). */
export function isExpanded(id: string, flipped: ReadonlySet<string>): boolean {
  return flipped.has(id) !== id.startsWith('g:');
}

/** Everything under it, side by side: In use holds its bytes, so there's nothing to reclaim. */
function heldFigure(rows: CleanupRow[]): Reclaim {
  return {
    bytes: rows.reduce((sum, r) => sum + r.ownBytes, 0),
    upTo: 0,
    estimated: false,
    atLeast: false,
  };
}

function headerOf(
  type: 'group' | 'kind',
  id: string,
  label: string,
  group: CleanupGroup,
  rows: CleanupRow[],
  report: CleanupReport,
  state: TreeState,
): TreeHeader {
  const markable = rows.filter((r) => !r.reason);
  const marked = markable.filter((r) => state.marked(r.key));
  const going: Going = marked.length > 0 ? goingOf(marked) : NOTHING_GOING;
  return {
    type,
    id,
    group,
    label,
    count: rows.length,
    expanded: state.query.trim() !== '' || isExpanded(id, state.flipped),
    markable: markable.map((r) => r.key),
    state: marked.length === 0 ? 'none' : marked.length === markable.length ? 'all' : 'some',
    marked: marked.length,
    ...(marked.length > 0 ? { markedFreed: reclaim(report.model, going) } : {}),
    figure: group === 'inUse' ? heldFigure(rows) : reclaim(report.model, goingOf(rows)),
  };
}

const objectRow = (row: CleanupRow, depth: 1 | 2, state: TreeState): TreeObject => {
  const failure = state.failures.get(row.key);
  return {
    type: 'object',
    id: row.key,
    depth,
    row,
    marked: state.marked(row.key),
    ...(failure ? { failure } : {}),
  };
};

/** What sorts a row among its siblings: what it would free; for In use, what it holds. */
const weightOf = (row: CleanupRow): number => (row.reason ? row.ownBytes : row.alone.bytes);

/**
 * The tree as lines: group ▸ kind ▸ object, each level by bytes, largest first. With a query, only
 * what matches and the headers above it, open. The build cache sits directly under its group: it has
 * no objects to pick between.
 */
export function cleanupTree(report: CleanupReport, state: TreeState): TreeRow[] {
  const shown = report.rows.filter((r) => matchesQuery(state.query, r.filter));
  const out: TreeRow[] = [];
  for (const group of CLEANUP_GROUPS) {
    const inGroup = shown.filter((r) => r.group === group);
    if (inGroup.length === 0) continue;
    const groupId = `g:${group}`;
    const header = headerOf('group', groupId, GROUP_LABELS[group], group, inGroup, report, state);
    out.push(header);
    if (!header.expanded) continue;

    const sections = [...new Set(inGroup.map((r) => r.section))].map((section) => {
      const rows = inGroup
        .filter((r) => r.section === section)
        .sort((a, b) => weightOf(b) - weightOf(a) || a.name.localeCompare(b.name));
      const id = `k:${group}:${section}`;
      return { section, rows, id, kind: headerOf('kind', id, section, group, rows, report, state) };
    });
    sections.sort((a, b) => b.kind.figure.bytes - a.kind.figure.bytes || a.section.localeCompare(b.section));

    for (const { rows, kind, section } of sections) {
      if (section === 'Build cache') {
        out.push(...rows.map((r) => objectRow(r, 1, state)));
        continue;
      }
      out.push(kind);
      if (kind.expanded) out.push(...rows.map((r) => objectRow(r, 2, state)));
    }
  }
  return out;
}

/** What `a` marks: every markable row the filter shows, collapsed or not. */
export function markableShown(report: CleanupReport, query: string): string[] {
  return report.rows.filter((r) => !r.reason && matchesQuery(query, r.filter)).map((r) => r.key);
}

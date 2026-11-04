import { t } from '@theme';
import type { CleanupGroup } from '@utils/cleanup';
import {
  GROUP_NOTES,
  type MarkState,
  type TreeHeader,
  type TreeObject,
  type TreeRow,
} from '@utils/cleanup-tree';
import { reclaimLabel } from '@utils/disk-usage';
import { escapeTags, humanBytes, oneLine, padEnd, truncate } from '@utils/format';
import { markCell, MARK_GUTTER } from '@ui/mark-keys';

const FIGURE_W = 19;
const PARTLY = `${t.yellow('–')} `;

const gutterOf = (state: MarkState): string => (state === 'some' ? PARTLY : markCell(state === 'all'));

/** Cuts plain text to fit, then makes it safe: measure and pad before escaping. */
const fit = (text: string, width: number): string => escapeTags(truncate(oneLine(text), Math.max(1, width)));

const groupColor = (group: CleanupGroup, text: string): string => {
  if (group === 'free') return t.green(text);
  if (group === 'could') return t.yellow(text);
  return t.red(text);
};

/** A row's columns. The figure lines up across all of them; the note takes what's left. */
function columns(width: number): { name: number; note: number } {
  // Two columns spare: the scrollbar takes one, and a row as wide as the item, with a space near its
  // end, is word-wrapped onto a line the one-row item never shows.
  const inner = Math.max(30, width - MARK_GUTTER - 2);
  const note = Math.max(10, Math.floor(inner * 0.36));
  return { name: Math.max(8, inner - note - FIGURE_W - 2), note };
}

/** `name` is already fitted to its column and `note` to its own. */
function line(gutter: string, name: string, figure: string, note: string, width: number): string {
  const { name: nameW } = columns(width);
  return `${gutter}${padEnd(name, nameW)} ${t.fg(figure.padStart(FIGURE_W))} ${note}`;
}

function headerLine(row: TreeHeader, width: number): string {
  const { name: nameW, note: noteW } = columns(width);
  const caret = t.accent(row.expanded ? '▾' : '▸');
  const indent = row.type === 'kind' ? '  ' : '';
  const count = String(row.count);
  const labelW = Math.max(1, nameW - indent.length - 2 - count.length - 1);
  const label = padEnd(fit(row.label, labelW), labelW);
  const shown = row.type === 'group' ? `{bold}${groupColor(row.group, label)}{/bold}` : t.fg(label);
  const name = `${indent}${caret} ${shown} ${t.dim(count)}`;

  const notes: string[] = [];
  if (row.markedFreed) notes.push(`${row.marked} marked · ${reclaimLabel(row.markedFreed)}`);
  else if (row.figure.upTo > 0)
    notes.push(`+ up to ${humanBytes(row.figure.upTo)} once the build cache goes`);
  if (row.type === 'group') notes.push(GROUP_NOTES[row.group]);
  else if (row.label === 'Images' && row.group === 'could')
    notes.push('shared layers count once all their images go');
  const figure = row.group === 'inUse' ? humanBytes(row.figure.bytes) : reclaimLabel(row.figure);
  return line(gutterOf(row.state), name, figure, t.comment(fit(notes.join(' · '), noteW)), width);
}

/** What deleting it frees, and of how much where shared layers or the cache make them differ. */
function objectFigure({ row }: TreeObject): string {
  if (row.fullBytes === null) return '?';
  if (row.reason) return humanBytes(row.ownBytes);
  const freed = reclaimLabel(row.alone);
  const same = humanBytes(row.alone.bytes) === humanBytes(row.fullBytes);
  return row.object === 'image' && !same ? `${freed} of ${humanBytes(row.fullBytes)}` : freed;
}

function objectLine(item: TreeObject, width: number): string {
  const { row, depth } = item;
  const { name: nameW, note: noteW } = columns(width);
  const indent = depth === 1 ? '  ' : '    ';
  const name = fit(row.name, nameW - indent.length);
  const shown = row.reason ? t.comment(name) : t.fg(name);

  let note: string;
  if (item.failure) {
    note = t.red(fit(`✗ ${item.failure}`, noteW));
  } else {
    const upTo =
      !row.reason && row.alone.upTo > 0
        ? `up to ${humanBytes(row.alone.upTo)} once the build cache goes`
        : '';
    const text = [row.note, upTo].filter(Boolean).join(' · ');
    note = t.comment(fit(text, noteW));
  }
  return line(markCell(item.marked), `${indent}${shown}`, objectFigure(item), note, width);
}

/** One list line for a row of the tree. `width` is the columns inside the list's border. */
export function cleanupLine(row: TreeRow, width: number): string {
  return row.type === 'object' ? objectLine(row, width) : headerLine(row, width);
}

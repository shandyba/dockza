import type { AlsoChanges, DeleteWorld } from '@models/docker';
import { shortReason } from '@utils/cleanup';
import { errorMessage, humanSizeMB, nameList, plural } from '@utils/format';
import type { ActionChoice, ActionDialog } from '@ui/containers/confirm-dialog';

/** How a list names its rows and deletes one, for the dialogs that delete several at once. */
export interface BulkTarget<T> {
  /** Singular, for counts: `3 volumes`. */
  noun: string;
  nameOf: (item: T) => string;
  remove: (item: T) => Promise<void>;
  /** Its size in MB, for what a clean-up frees; 0 when unknown. */
  sizeMB?: (item: T) => number;
  /** What these free together, in MB, where sizes don't just add up; null until it can be told. */
  freedMB?: (items: T[], world: DeleteWorld) => number | null;
  /** The listings besides the tab's own that deleting these changes (`alsoFor`). */
  also?: (items: T[]) => AlsoChanges;
  /** What a clean-up of these says it leaves alone, in place of "nothing in use". */
  cleanupNote?: string;
}

/**
 * A kind of row `D` deletes all of at once: every dangling volume, say. The same kind of leftover
 * takes the same key in every view (`d` dangling, `o` orphaned, `u` unused).
 */
export interface Cleanup<T> {
  key: string;
  label: string;
  /** What qualifies, after its count. */
  detail: string;
  matches: (item: T) => boolean;
}

/**
 * Deletes each in turn: one at a time, so the daemon sees what a person would do, and a failure
 * doesn't stop the rest. Throws one error naming everything that failed, with the first reason
 * (the rest are usually alike).
 */
export async function removeEach<T>(target: BulkTarget<T>, items: T[]): Promise<void> {
  const failed: string[] = [];
  let reason = '';
  for (const item of items) {
    try {
      await target.remove(item);
    } catch (err) {
      failed.push(target.nameOf(item));
      reason ||= shortReason(errorMessage(err));
    }
  }
  if (failed.length === 0) return;
  const removed = items.length - failed.length;
  throw new Error(
    `Removed ${removed} of ${plural(items.length, target.noun)}; couldn't remove ${nameList(failed)} — ${reason}`,
  );
}

/** Deleting these, as a dialog choice: says so as it starts and once it's done. */
export function removing<T>(
  target: BulkTarget<T>,
  items: T[],
): Pick<ActionChoice, 'run' | 'also' | 'pending' | 'done'> {
  const what = plural(items.length, target.noun);
  const also = target.also?.(items);
  return {
    run: () => removeEach(target, items),
    ...(also ? { also } : {}),
    pending: `Removing ${what}…`,
    done: `Removed ${what}`,
  };
}

/**
 * `D`: one choice per kind of leftover, each with how many there are and, where the list knows, the
 * space they take. `pool` is what may be deleted among the rows shown, so the filter narrows it;
 * `shown` says how many rows that was, when a filter is on. The pick is the confirmation.
 */
export function cleanupDialog<T>(
  target: BulkTarget<T>,
  cleanups: Cleanup<T>[],
  pool: T[],
  shown?: number,
  world?: DeleteWorld,
): ActionDialog {
  const picks = cleanups.map((c) => {
    const items = pool.filter(c.matches);
    const freed = world && target.freedMB ? target.freedMB(items, world) : null;
    const mb = freed ?? (target.sizeMB ? items.reduce((sum, i) => sum + target.sizeMB!(i), 0) : 0);
    return {
      cleanup: c,
      items,
      count: plural(items.length, target.noun),
      size: mb > 0 ? humanSizeMB(mb) : '—',
    };
  });
  const countW = Math.max(...picks.map((p) => p.count.length));
  // A size column only where the list knows one: `—` for a kind whose size it doesn't.
  const sizeW = picks.some((p) => p.size !== '—') ? Math.max(...picks.map((p) => p.size.length)) : 0;

  const choices = picks.map(({ cleanup, items, count, size }): ActionChoice => {
    const amount = sizeW > 0 ? `${count.padStart(countW)} · ${size.padStart(sizeW)}` : count.padStart(countW);
    return {
      key: cleanup.key,
      label: cleanup.label,
      detail: `${amount}   ${cleanup.detail}`,
      danger: true,
      ...(items.length === 0 ? { disabled: 'none' } : {}),
      ...removing(target, items),
    };
  });

  const scope = shown === undefined ? '' : `Only among the ${shown} the filter shows. `;
  return {
    title: `Clean up ${target.noun}s?`,
    message: `${scope}${target.cleanupNote ?? 'Deleted for good; nothing in use is touched.'}`,
    danger: true,
    choices,
  };
}

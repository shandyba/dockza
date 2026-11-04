import { describe, it, expect, vi } from 'vitest';
import { cleanupDialog, removeEach, type BulkTarget, type Cleanup } from '@ui/bulk-actions';

interface Vol {
  name: string;
  mb: number;
  kind: 'dangling' | 'orphaned' | 'named';
}

const vol = (name: string, kind: Vol['kind'], mb = 0): Vol => ({ name, kind, mb });

function target(fail: string[] = []): BulkTarget<Vol> & { removed: string[] } {
  const removed: string[] = [];
  return {
    noun: 'volume',
    nameOf: (v) => v.name,
    remove: async (v) => {
      if (fail.includes(v.name)) throw new Error(`Failed to remove volume ${v.name}: in use`);
      removed.push(v.name);
    },
    sizeMB: (v) => v.mb,
    removed,
  };
}

const CLEANUPS: Cleanup<Vol>[] = [
  { key: 'd', label: 'Dangling', detail: 'anonymous', matches: (v) => v.kind === 'dangling' },
  { key: 'o', label: 'Orphaned', detail: 'project gone', matches: (v) => v.kind === 'orphaned' },
  { key: 'u', label: 'All unused', detail: 'everything', matches: () => true },
];

describe('removeEach', () => {
  it('removes every one, in order', async () => {
    const t = target();
    await removeEach(t, [vol('a', 'named'), vol('b', 'named')]);
    expect(t.removed).toEqual(['a', 'b']);
  });

  it('carries on past a failure, then names every failure with the first reason', async () => {
    const t = target(['b', 'c']);
    await expect(removeEach(t, [vol('a', 'named'), vol('b', 'named'), vol('c', 'named')])).rejects.toThrow(
      "Removed 1 of 3 volumes; couldn't remove b and c — in use",
    );
    expect(t.removed).toEqual(['a']);
  });
});

describe('cleanupDialog', () => {
  const pool = [vol('x1', 'dangling', 82), vol('x2', 'dangling', 1024), vol('p_data', 'named', 30)];

  it('offers each kind with its count and size, aligned, and greys out an empty one', () => {
    const d = cleanupDialog(target(), CLEANUPS, pool);
    expect(d.title).toBe('Clean up volumes?');
    expect(d.message).toBe('Deleted for good; nothing in use is touched.');
    const [dangling, orphaned, unused] = d.choices;
    expect(dangling.detail).toBe('2 volumes · 1.1 GiB   anonymous');
    expect(orphaned.disabled).toBe('none');
    expect(orphaned.detail).toBe('0 volumes ·       —   project gone');
    expect(unused.detail).toBe('3 volumes · 1.1 GiB   everything');
    expect(d.choices.every((c) => c.danger)).toBe(true);
  });

  it('deletes exactly the kind picked', async () => {
    const t = target();
    const d = cleanupDialog(t, CLEANUPS, pool);
    await d.choices[0].run();
    expect(t.removed).toEqual(['x1', 'x2']);
  });

  it('says when the filter narrowed what it looks at', () => {
    const d = cleanupDialog(target(), CLEANUPS, pool, 5);
    expect(d.message).toBe('Only among the 5 the filter shows. Deleted for good; nothing in use is touched.');
  });

  it('says what a list leaves alone, where that is not "in use"', () => {
    const d = cleanupDialog({ ...target(), cleanupNote: 'Their volumes stay.' }, CLEANUPS, pool);
    expect(d.message).toBe('Their volumes stay.');
  });

  it('reports the listings a choice changes', () => {
    const d = cleanupDialog({ ...target(), also: () => ({ networks: true }) }, CLEANUPS, pool);
    expect(d.choices[0].also).toEqual({ networks: true });
  });

  it('asks the list what they free together, over adding their sizes', () => {
    const world = { containers: [], images: [], volumes: [], networks: [] };
    const freedMB = vi.fn(() => 2048);
    const d = cleanupDialog({ ...target(), freedMB }, CLEANUPS, pool, undefined, world);
    expect(d.choices[0].detail).toContain('2.0 GiB');
    expect(freedMB).toHaveBeenCalled();
  });

  it('falls back on sizes while the list cannot tell yet', () => {
    const world = { containers: [], images: [], volumes: [], networks: [] };
    const d = cleanupDialog({ ...target(), freedMB: () => null }, CLEANUPS, pool, undefined, world);
    expect(d.choices[0].detail).toBe(cleanupDialog(target(), CLEANUPS, pool).choices[0].detail);
  });

  it('leaves the size out when the list knows none', () => {
    const t = { ...target(), sizeMB: undefined };
    const d = cleanupDialog(t, CLEANUPS, pool);
    expect(d.choices[0].detail).toBe('2 volumes   anonymous');
  });
});

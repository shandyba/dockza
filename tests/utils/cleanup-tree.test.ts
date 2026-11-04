import { describe, it, expect } from 'vitest';
import type { ContainerInfo, DeleteWorld, DiskUsage } from '@models/docker';
import { classifyCleanup } from '@utils/cleanup';
import {
  cleanupTree,
  isExpanded,
  isHeader,
  markableShown,
  type TreeHeader,
  type TreeObject,
  type TreeRow,
  type TreeState,
} from '@utils/cleanup-tree';
import { diskModel } from '@utils/disk-usage';
import { makeContainer, makeImage, makeNetwork, makeVolume } from '../fixtures';

const ANON = 'b'.repeat(64);

const live: ContainerInfo = makeContainer({ id: 'r', name: 'web', imageId: 'sha256:held' });
const world: DeleteWorld = {
  containers: [live],
  images: [
    makeImage('sha256:small', ['small:1']),
    makeImage('sha256:big', ['big:1']),
    makeImage('sha256:dang', []),
    makeImage('sha256:held', ['held:1'], {
      users: [{ id: 'r', name: 'web', status: 'running', exitCode: 0 }],
    }),
  ],
  volumes: [makeVolume(ANON, { anonymous: true }), makeVolume('db', { stack: 'shop' })],
  networks: [makeNetwork('unused')],
};
const img = (id: string, sizeBytes: number, containers = 0) => ({
  id: `sha256:${id}`,
  parentId: '',
  sizeBytes,
  sharedBytes: 0,
  containers,
});
const usage: DiskUsage = {
  layersBytes: 0,
  images: [img('small', 10), img('big', 100), img('dang', 5), img('held', 50, 1)],
  containers: [],
  volumes: [
    { name: ANON, sizeBytes: 7, refCount: 0 },
    { name: 'db', sizeBytes: 70, refCount: 0 },
  ],
  cache: [{ id: 'f', sizeBytes: 30, shared: false, inUse: false }],
};
const pull = { layers: [], sizes: [], recover: 'pull' as const };
const report = classifyCleanup(world, diskModel(usage, new Map(usage.images.map((i) => [i.id, pull]))));

const stateOf = (extra: Partial<TreeState> = {}): TreeState => ({
  flipped: new Set(),
  query: '',
  marked: () => false,
  failures: new Map(),
  ...extra,
});

const ids = (rows: TreeRow[]): string[] => rows.map((r) => r.id);
const header = (rows: TreeRow[], id: string): TreeHeader => {
  const row = rows.find((r) => r.id === id);
  if (!row || !isHeader(row)) throw new Error(`no header ${id}`);
  return row;
};

const allOpen = new Set(['k:free:Images, dangling', 'k:free:Volumes, anonymous', 'k:could:Images']);

describe('cleanupTree', () => {
  it('opens on groups in the order of the task, kinds closed', () => {
    const rows = cleanupTree(report, stateOf());
    expect(rows.filter((r) => r.type === 'group').map((r) => r.id)).toEqual(['g:free', 'g:could', 'g:inUse']);
    expect(rows.every((r) => r.type !== 'object' || (r as TreeObject).depth === 1)).toBe(true);
  });

  it('starts groups open and kinds closed, and flips both', () => {
    expect(isExpanded('g:free', new Set())).toBe(true);
    expect(isExpanded('g:free', new Set(['g:free']))).toBe(false);
    expect(isExpanded('k:free:Images', new Set())).toBe(false);
    expect(isExpanded('k:free:Images', new Set(['k:free:Images']))).toBe(true);
    expect(ids(cleanupTree(report, stateOf({ flipped: new Set(['g:could']) })))).not.toContain(
      'k:could:Images',
    );
  });

  it('sorts kinds and objects by what they free, largest first', () => {
    const rows = cleanupTree(report, stateOf({ flipped: allOpen }));
    const could = rows.map((r) => r.id).filter((id) => id.startsWith('i:sha256:'));
    expect(could.indexOf('i:sha256:big')).toBeLessThan(could.indexOf('i:sha256:small'));
    const free = ids(rows).filter((id) => id.startsWith('k:free'));
    expect(free).toEqual(['k:free:Volumes, anonymous', 'k:free:Images, dangling']);
  });

  it('keeps the build cache directly under its group', () => {
    const rows = cleanupTree(report, stateOf());
    expect(rows.find((r) => r.id === 'cache')).toMatchObject({ type: 'object', depth: 1 });
    expect(ids(rows)).not.toContain('k:could:Build cache');
  });

  it('a kind and a group figure the set together', () => {
    const rows = cleanupTree(report, stateOf());
    expect(header(rows, 'k:could:Images').figure.bytes).toBe(110);
    // Images, the named volume, the cache: everything in the group going at once.
    expect(header(rows, 'g:could').figure.bytes).toBe(110 + 70 + 30);
  });

  it('In use counts what it holds, not what it frees', () => {
    expect(header(cleanupTree(report, stateOf()), 'g:inUse').figure.bytes).toBe(50 + 0);
  });

  it('shows only what the filter matches and the headers above it, open', () => {
    const rows = cleanupTree(report, stateOf({ query: 'big' }));
    expect(ids(rows)).toEqual(['g:could', 'k:could:Images', 'i:sha256:big']);
    expect(header(rows, 'k:could:Images').count).toBe(1);
  });

  it('matches on kind and on stack', () => {
    expect(ids(cleanupTree(report, stateOf({ query: 'shop' })))).toContain('v:db');
    expect(ids(cleanupTree(report, stateOf({ query: 'network' })))).toContain('n:unused');
  });

  describe('marks', () => {
    it('a header reads none, some or all of what it can mark', () => {
      const some = cleanupTree(report, stateOf({ flipped: allOpen, marked: (k) => k === 'i:sha256:big' }));
      expect(header(some, 'k:could:Images').state).toBe('some');
      const all = cleanupTree(
        report,
        stateOf({ marked: (k) => k === 'i:sha256:big' || k === 'i:sha256:small' }),
      );
      expect(header(all, 'k:could:Images').state).toBe('all');
      expect(header(all, 'k:could:Images').marked).toBe(2);
      expect(header(all, 'k:could:Images').markedFreed?.bytes).toBe(110);
      expect(header(all, 'g:free').state).toBe('none');
    });

    it('In use has nothing to mark; the rest of its row stands', () => {
      expect(header(cleanupTree(report, stateOf()), 'g:inUse').markable).toEqual([]);
    });

    it('a header marks only what the filter shows', () => {
      const rows = cleanupTree(report, stateOf({ query: 'big' }));
      expect(header(rows, 'k:could:Images').markable).toEqual(['i:sha256:big']);
    });

    it('an object carries its mark and why it failed', () => {
      const rows = cleanupTree(
        report,
        stateOf({
          flipped: allOpen,
          marked: (k) => k === 'i:sha256:big',
          failures: new Map([['i:sha256:big', 'conflict']]),
        }),
      );
      expect(rows.find((r) => r.id === 'i:sha256:big')).toMatchObject({ marked: true, failure: 'conflict' });
    });
  });
});

describe('markableShown', () => {
  it('never takes In use', () => {
    expect(markableShown(report, '')).not.toContain('i:sha256:held');
    expect(markableShown(report, '')).toContain('cache');
  });

  it('narrows with the filter, collapsed rows included', () => {
    expect(markableShown(report, 'small')).toEqual(['i:sha256:small']);
  });
});

import { describe, it, expect } from 'vitest';
import type { ContainerInfo, ContainerUser, DeleteWorld, DiskUsage, ImageLayers } from '@models/docker';
import {
  classifyCleanup,
  cleanupSummary,
  goingOf,
  planCleanup,
  planSize,
  shortReason,
  type CleanupGroup,
  type CleanupReport,
  type CleanupRow,
} from '@utils/cleanup';
import { diskModel, reclaim } from '@utils/disk-usage';
import { makeContainer, makeImage, makeNetwork, makeVolume } from '../fixtures';

const ANON = 'a'.repeat(64);
const mib = 1024 * 1024;

const user = (c: ContainerInfo): ContainerUser => ({
  id: c.id,
  name: c.name,
  status: c.status,
  exitCode: c.exitCode,
});

const stopped = (extra: Partial<ContainerInfo> = {}): ContainerInfo =>
  makeContainer({ status: 'exited', ...extra });

const running = (extra: Partial<ContainerInfo> = {}): ContainerInfo =>
  makeContainer({ status: 'running', ...extra });

const noUsage: DiskUsage = { layersBytes: 0, images: [], containers: [], volumes: [], cache: [] };

const world = (extra: Partial<DeleteWorld>): DeleteWorld => ({
  containers: [],
  images: [],
  volumes: [],
  networks: [],
  ...extra,
});

const report = (
  w: DeleteWorld,
  usage: Partial<DiskUsage> = {},
  layers: Map<string, ImageLayers> = new Map(),
): CleanupReport => classifyCleanup(w, diskModel({ ...noUsage, ...usage }, layers));

const rowFor = (r: CleanupReport, key: string): CleanupRow => {
  const row = r.rows.find((x) => x.key === key);
  if (!row) throw new Error(`no row ${key}`);
  return row;
};

const hidden = (extra: Partial<DiskUsage['containers'][number]> = {}) => ({
  id: 'x',
  name: 'ext-svc',
  imageId: '',
  rwBytes: 0,
  volumes: [],
  networks: [],
  ...extra,
});

describe('classifyCleanup: images', () => {
  const key = 'i:sha256:i';

  it.each<[string, Partial<DeleteWorld>, CleanupGroup, string]>([
    ['no tags, no users', { images: [makeImage('sha256:i', [])] }, 'free', 'dangling'],
    ['tagged, no users', { images: [makeImage('sha256:i', ['a:1'])] }, 'could', ''],
    [
      'only stopped users',
      {
        containers: [stopped({ id: 'c', name: 'old', imageId: 'sha256:i' })],
        images: [makeImage('sha256:i', ['a:1'], { users: [user(stopped({ id: 'c', name: 'old' }))] })],
      },
      'could',
      'takes stopped old',
    ],
    [
      'a running user',
      {
        containers: [running({ id: 'c', name: 'web', imageId: 'sha256:i' })],
        images: [makeImage('sha256:i', ['a:1'], { users: [user(running({ id: 'c', name: 'web' }))] })],
      },
      'inUse',
      'in use by running web',
    ],
    [
      'a stopped user another container runs inside',
      {
        containers: [
          stopped({
            id: 'c',
            name: 'old',
            imageId: 'sha256:i',
            links: [
              {
                relation: 'shares-network',
                container: user(running({ id: 'r', name: 'side' })),
                target: 'side',
              },
            ],
          }),
        ],
        images: [makeImage('sha256:i', ['a:1'], { users: [user(stopped({ id: 'c', name: 'old' }))] })],
      },
      'inUse',
      'side runs in its network',
    ],
  ])('%s', (_name, w, group, note) => {
    const row = rowFor(report(world(w)), key);
    expect(row.group).toBe(group);
    expect(row.note).toBe(note);
    expect(Boolean(row.reason)).toBe(group === 'inUse');
  });

  it('a hidden user holds it, though the listing says nothing does', () => {
    const r = report(world({ images: [makeImage('sha256:i', ['a:1'])] }), {
      containers: [hidden({ imageId: 'sha256:i' })],
    });
    expect(rowFor(r, key)).toMatchObject({
      group: 'inUse',
      reason: 'in use by ext-svc, hidden from the listing',
    });
  });

  it("df counting more users than are listed holds it, and says only that when it can't say who", () => {
    const r = report(world({ images: [makeImage('sha256:i', ['a:1'])] }), {
      images: [{ id: 'sha256:i', parentId: '', sizeBytes: 1, sharedBytes: 0, containers: 1 }],
    });
    expect(rowFor(r, key)).toMatchObject({
      group: 'inUse',
      reason: 'the daemon counts 1 more container using it than the listing shows',
    });
    const c = stopped({ id: 'c', name: 'old', imageId: 'sha256:i' });
    const twoMore = report(
      world({ containers: [c], images: [makeImage('sha256:i', ['a:1'], { users: [user(c)] })] }),
      { images: [{ id: 'sha256:i', parentId: '', sizeBytes: 1, sharedBytes: 0, containers: 3 }] },
    );
    expect(rowFor(twoMore, key).reason).toBe(
      'the daemon counts 2 more containers using it than the listing shows',
    );
  });

  it.each<[ImageLayers['recover'], string, boolean]>([
    ['pull', 'pull again', false],
    ['rebuild', 'rebuild', true],
  ])('recovery %s reads %s', (recover, note, rebuild) => {
    const layers = new Map([['sha256:i', { layers: [], sizes: [], recover }]]);
    const r = report(world({ images: [makeImage('sha256:i', ['a:1'])] }), {}, layers);
    expect(rowFor(r, key)).toMatchObject({ note, rebuild });
  });
});

describe('classifyCleanup: volumes', () => {
  it('anonymous and unused is Free, not at risk: nothing can ask for it again', () => {
    const r = report(world({ volumes: [makeVolume(ANON, { anonymous: true })] }));
    expect(rowFor(r, `v:${ANON}`)).toMatchObject({
      group: 'free',
      section: 'Volumes, anonymous',
      dataAtRisk: false,
      name: ANON.slice(0, 12),
    });
  });

  it('named and unused is Could, and at risk', () => {
    const r = report(world({ volumes: [makeVolume('db', { orphaned: true })] }));
    expect(rowFor(r, 'v:db')).toMatchObject({
      group: 'could',
      dataAtRisk: true,
      note: "data can't be recovered · orphaned",
    });
  });

  it('only stopped users is Could, needing them', () => {
    const c = stopped({ id: 'c', name: 'old' });
    const named = makeVolume('db', { users: [{ ...user(c), destination: '/d', rw: true }] });
    const anon = makeVolume(ANON, {
      anonymous: true,
      users: [{ ...user(c), destination: '/d', rw: true }],
    });
    const r = report(world({ containers: [c], volumes: [named, anon] }));
    expect(rowFor(r, 'v:db')).toMatchObject({ group: 'could', dataAtRisk: true });
    expect(rowFor(r, 'v:db').requires.map((u) => u.id)).toEqual(['c']);
    expect(rowFor(r, `v:${ANON}`)).toMatchObject({ group: 'could', dataAtRisk: false });
  });

  it('a running user is In use', () => {
    const c = running({ id: 'c', name: 'web' });
    const v = makeVolume('db', { users: [{ ...user(c), destination: '/d', rw: true }] });
    expect(rowFor(report(world({ containers: [c], volumes: [v] })), 'v:db').reason).toBe(
      'in use by running web',
    );
  });

  it("a hidden mount holds it, and so does a RefCount above who's listed", () => {
    const by = report(world({ volumes: [makeVolume('db')] }), {
      containers: [hidden({ volumes: ['db'] })],
    });
    expect(rowFor(by, 'v:db').group).toBe('inUse');
    const counted = report(world({ volumes: [makeVolume('db')] }), {
      volumes: [{ name: 'db', sizeBytes: 5, refCount: 1 }],
    });
    expect(rowFor(counted, 'v:db').reason).toBe(
      'the daemon counts 1 more container using it than the listing shows',
    );
  });

  it("says when it knows nothing of its size, and doesn't count it as zero", () => {
    const r = report(world({ volumes: [makeVolume('nfs')] }), {
      volumes: [{ name: 'nfs', sizeBytes: null, refCount: null }],
    });
    expect(rowFor(r, 'v:nfs').fullBytes).toBeNull();
    expect(rowFor(r, 'v:nfs').alone.atLeast).toBe(true);
  });

  it('names the image and stack it came from when known', () => {
    const c = stopped({ id: 'c', name: 'old' });
    const v = makeVolume(ANON, {
      anonymous: true,
      stack: 'shop',
      users: [{ ...user(c), destination: '/d', rw: true }],
      provenance: [{ imageId: 'i', image: 'pg:18', path: '/d' }],
    });
    expect(rowFor(report(world({ containers: [c], volumes: [v] })), `v:${ANON}`).note).toBe(
      'takes stopped old · of shop · made by pg:18 /d',
    );
  });
});

describe('classifyCleanup: containers', () => {
  it('stopped is Could; says whether compose brings it back', () => {
    const plain = stopped({ id: 'a', name: 'a' });
    const composed = stopped({
      id: 'b',
      name: 'b',
      compose: { project: 'p', service: 's', configFiles: [], dependsOn: [], oneoff: false },
    });
    const r = report(world({ containers: [plain, composed] }));
    expect(rowFor(r, 'c:a').note).toContain('not recoverable');
    expect(rowFor(r, 'c:b').note).toContain('compose up recreates it');
    expect(rowFor(r, 'c:a').group).toBe('could');
  });

  it.each(['running', 'paused', 'restarting', 'removing'] as const)('%s is In use', (status) => {
    const r = report(world({ containers: [makeContainer({ id: 'c', status })] }));
    expect(rowFor(r, 'c:c')).toMatchObject({ group: 'inUse', reason: status });
  });

  it('stopped, but another runs in its network, is In use', () => {
    const c = stopped({
      id: 'c',
      links: [
        { relation: 'shares-network', container: user(running({ id: 'r', name: 'side' })), target: 'side' },
      ],
    });
    expect(rowFor(report(world({ containers: [c] })), 'c:c').reason).toBe('side runs in its network');
  });

  it('hidden is In use with its writable layer, and has no detail to open', () => {
    const r = report(world({}), { containers: [hidden({ rwBytes: 9 })] });
    expect(rowFor(r, 'c:x')).toMatchObject({
      group: 'inUse',
      ownBytes: 9,
      reason: 'hidden from the listing',
    });
    expect(rowFor(r, 'c:x').noDetail).toContain('ext-svc');
    expect(rowFor(r, 'c:x').ref).toBeUndefined();
  });
});

describe('classifyCleanup: networks', () => {
  it('built-in or in use is not listed: they hold no disk', () => {
    const c = stopped({ id: 'c' });
    const r = report(
      world({
        networks: [
          makeNetwork('bridge', { builtin: true }),
          makeNetwork('used', { users: [{ ...user(c), ip: '', aliases: [] }] }),
          makeNetwork('side'),
        ],
      }),
      { containers: [hidden({ networks: ['side'] })] },
    );
    expect(r.rows.filter((x) => x.object === 'network')).toEqual([]);
  });

  it('unused and orphaned is Free; just unused, Could', () => {
    const r = report(world({ networks: [makeNetwork('old', { orphaned: true }), makeNetwork('mine')] }));
    expect(rowFor(r, 'n:old').group).toBe('free');
    expect(rowFor(r, 'n:mine').group).toBe('could');
  });
});

describe('classifyCleanup: build cache', () => {
  const r = report(world({}), {
    cache: [
      { id: 'free', sizeBytes: 30, shared: false, inUse: false },
      { id: 'held', sizeBytes: 400, shared: true, inUse: false },
      { id: 'busy', sizeBytes: 50, shared: true, inUse: true },
    ],
  });

  it('what nothing holds is one Could row', () => {
    expect(rowFor(r, 'cache')).toMatchObject({ group: 'could', ownBytes: 30 });
    expect(rowFor(r, 'cache').reason).toBeUndefined();
    expect(rowFor(r, 'cache').alone.bytes).toBe(30);
  });

  it('what images or a running build hold is In use, a row each', () => {
    expect(rowFor(r, 'cache:held')).toMatchObject({ group: 'inUse', ownBytes: 400 });
    expect(rowFor(r, 'cache:busy')).toMatchObject({ group: 'inUse', reason: 'a build is running' });
  });

  it('has no row for what is not there', () => {
    expect(report(world({})).rows).toEqual([]);
  });
});

describe('classifyCleanup: figures', () => {
  it('a row frees what it alone frees, with the stopped containers it takes', () => {
    const c = stopped({ id: 'c', name: 'old', imageId: 'sha256:i' });
    const r = report(
      world({
        containers: [c],
        images: [makeImage('sha256:i', ['a:1'], { users: [user(c)] })],
      }),
      {
        images: [{ id: 'sha256:i', parentId: '', sizeBytes: 100, sharedBytes: 0, containers: 1 }],
        containers: [hidden({ id: 'c', name: 'old', rwBytes: 7 })],
      },
      new Map([['sha256:i', { layers: [], sizes: [], recover: 'pull' }]]),
    );
    expect(rowFor(r, 'i:sha256:i').alone.bytes).toBe(107);
  });

  it('adds up everything that can go, the cache too, In use aside', () => {
    const live = running({ id: 'r', name: 'web', imageId: 'sha256:h' });
    const r = report(
      world({
        containers: [live],
        images: [makeImage('sha256:i', ['a:1']), makeImage('sha256:h', ['h:1'], { users: [user(live)] })],
      }),
      {
        images: [
          { id: 'sha256:i', parentId: '', sizeBytes: 100, sharedBytes: 0, containers: 0 },
          { id: 'sha256:h', parentId: '', sizeBytes: 900, sharedBytes: 0, containers: 1 },
        ],
        cache: [{ id: 'f', sizeBytes: 30, shared: false, inUse: false }],
      },
    );
    expect(r.reclaimable.bytes).toBe(130);
  });
});

describe('planCleanup', () => {
  const lone = makeImage('sha256:lone', ['lone:1']);
  const oldC = stopped({ id: 'c-old', name: 'old', imageId: 'sha256:used' });
  const used = makeImage('sha256:used', ['used:1', 'used:2'], { users: [user(oldC)] });
  const namedVol = makeVolume('db');
  const anon = makeVolume(ANON, { anonymous: true });
  const w = world({ containers: [oldC], images: [lone, used], volumes: [namedVol, anon] });
  const r = report(w);

  const keys = ['i:sha256:lone', 'i:sha256:used', 'v:db', `v:${ANON}`, 'c:c-old'];

  it('y takes what needs nothing else; the stopped container itself is a marked row', () => {
    const plan = planCleanup(keys, r, w, 'y');
    expect(plan.rows.map((x) => x.key).sort()).toEqual(['c:c-old', 'i:sha256:lone', `v:${ANON}`].sort());
    expect(plan.left.map((x) => x.key).sort()).toEqual(['i:sha256:used', 'v:db'].sort());
  });

  it('c takes stopped users along; a named volume still waits', () => {
    const plan = planCleanup(['i:sha256:used', 'v:db'], r, w, 'c');
    expect(plan.images.map((i) => i.key)).toEqual(['i:sha256:used']);
    expect(plan.containers).toEqual([{ key: 'c:c-old', id: 'c-old', name: 'old', requires: [] }]);
    expect(plan.volumes).toEqual([]);
  });

  it('a takes named volumes too, by name, never rm -v', () => {
    const plan = planCleanup(['v:db'], r, w, 'a');
    expect(plan.volumes).toEqual([{ key: 'v:db', id: 'db', name: 'db', requires: [] }]);
    expect(plan.containers).toEqual([]);
  });

  it('deletes an image by its tags, then its ID, and requires its users gone', () => {
    const [step] = planCleanup(['i:sha256:used'], r, w, 'c').images;
    expect(step.refs).toEqual(['used:1', 'sha256:used']);
    expect(step.requires).toEqual(['c-old']);
  });

  it('In use is blocked whatever the pick', () => {
    const live = running({ id: 'r', name: 'web', imageId: 'sha256:h' });
    const held = makeImage('sha256:h', ['h:1'], { users: [user(live)] });
    const lw = world({ containers: [live], images: [held] });
    const plan = planCleanup(['i:sha256:h'], report(lw), lw, 'a');
    expect(plan.rows).toEqual([]);
    expect(plan.blocked).toEqual([{ key: 'i:sha256:h', name: 'h:1', reason: 'in use by running web' }]);
  });

  it('ignores marks with nothing behind them', () => {
    expect(planCleanup(['i:gone'], r, w, 'a').rows).toEqual([]);
  });

  it('takes a marked image and its marked stopped user as one step each', () => {
    const plan = planCleanup(['i:sha256:used', 'c:c-old'], r, w, 'c');
    expect(plan.containers.map((c) => c.key)).toEqual(['c:c-old']);
    expect(planSize(plan)).toBe(2);
  });

  it('takes children before parents: a parent cannot go first on the classic store', () => {
    const images = ['sha256:gp', 'sha256:p', 'sha256:ch'].map((id) => makeImage(id, [`${id.slice(7)}:1`]));
    const iw = world({ images });
    const ir = report(iw, {
      images: [
        { id: 'sha256:gp', parentId: '', sizeBytes: 1, sharedBytes: 0, containers: 0 },
        { id: 'sha256:p', parentId: 'sha256:gp', sizeBytes: 1, sharedBytes: 0, containers: 0 },
        { id: 'sha256:ch', parentId: 'sha256:p', sizeBytes: 1, sharedBytes: 0, containers: 0 },
      ],
    });
    const plan = planCleanup(['i:sha256:gp', 'i:sha256:p', 'i:sha256:ch'], ir, iw, 'y');
    expect(plan.images.map((i) => i.id)).toEqual(['sha256:ch', 'sha256:p', 'sha256:gp']);
  });

  describe('when a container it needs has to stay', () => {
    // `broken` runs `side` in its network, and `side` isn't going.
    const side = running({ id: 'r', name: 'side' });
    const broken = stopped({
      id: 'b',
      name: 'broken',
      imageId: 'sha256:x',
      links: [{ relation: 'shares-network', container: user(side), target: 'side' }],
    });
    const fine = stopped({ id: 'f', name: 'fine', imageId: 'sha256:x' });
    const x = makeImage('sha256:x', ['x:1'], { users: [user(broken), user(fine)] });
    const bw = world({ containers: [broken, fine, side], images: [x] });

    it('takes neither: nothing goes for the sake of a row that stays', () => {
      const br = report(bw);
      // Classified In use already: the same answer whichever way the marks arrive.
      expect(rowFor(br, 'i:sha256:x').group).toBe('inUse');
      const forced: CleanupReport = {
        ...br,
        rows: br.rows.map((row) =>
          row.key === 'i:sha256:x'
            ? { ...row, reason: undefined, group: 'could', requires: [user(broken), user(fine)] }
            : row,
        ),
      };
      const plan = planCleanup(['i:sha256:x'], forced, bw, 'c');
      expect(plan.rows).toEqual([]);
      expect(plan.containers).toEqual([]);
      expect(plan.blocked).toEqual([{ key: 'i:sha256:x', name: 'x:1', reason: 'side runs in its network' }]);
    });
  });
});

describe('goingOf', () => {
  it('reads as what reclaim counts, each container once', () => {
    const oldC = stopped({ id: 'c', name: 'old' });
    const w = world({
      containers: [oldC],
      images: [makeImage('sha256:i', ['a:1'], { users: [user(oldC)] })],
      volumes: [makeVolume('v', { users: [{ ...user(oldC), destination: '/d', rw: true }] })],
    });
    const r = report(w, { cache: [{ id: 'f', sizeBytes: 1, shared: false, inUse: false }] });
    expect(goingOf(r.rows)).toEqual({
      images: ['sha256:i'],
      containers: ['c'],
      volumes: ['v'],
      cache: true,
    });
    expect(reclaim(r.model, goingOf(r.rows)).bytes).toBe(1);
  });
});

describe('shortReason', () => {
  it.each([
    [
      'Failed to remove container 2790: (HTTP code 409) unexpected - cannot remove container "/late": container is running: stop the container',
      'container is running: stop the container',
    ],
    [
      'Failed to remove image sha256:abc: (HTTP code 409) conflict - unable to delete abc (must be forced)',
      'unable to delete abc (must be forced)',
    ],
    [
      'Failed to remove container 2790: (HTTP code 409) unexpected - cannot remove container "/late": container is running: stop the container before removing or force remove',
      'container is running',
    ],
    ['Failed to clear the build cache: busy', 'busy'],
    ['Failed to read disk usage: (HTTP code 500) server error - df is down ', 'df is down'],
    ['something else', 'something else'],
  ])('%s', (message, reason) => {
    expect(shortReason(message)).toBe(reason);
  });
});

describe('cleanupSummary', () => {
  const bad = { key: 'k', name: 'a', reason: 'conflict' };

  it('says how many went and what it freed', () => {
    expect(cleanupSummary({ removed: ['x', 'y'], failed: [], skipped: [] }, 5 * mib)).toBe(
      'Removed 2 objects · freed ~5 MiB',
    );
  });

  it('leaves the figure out when the disk could not be read back', () => {
    expect(cleanupSummary({ removed: ['x'], failed: [], skipped: [] }, null)).toBe('Removed 1 object');
  });

  it('never says it freed less than nothing', () => {
    expect(cleanupSummary({ removed: ['x'], failed: [], skipped: [] }, -5)).toContain('freed ~0 B');
  });

  it('names what failed or was skipped, with the first reason', () => {
    expect(
      cleanupSummary(
        { removed: ['x'], failed: [bad], skipped: [{ key: 'j', name: 'b', reason: 'c stayed' }] },
        mib,
      ),
    ).toBe("Removed 1 of 3 · freed ~1 MiB · couldn't remove a and b — conflict");
  });
});

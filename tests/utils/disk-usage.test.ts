import { describe, it, expect } from 'vitest';
import type { DiskUsage, ImageLayers } from '@models/docker';
import {
  diskModel,
  freedImages,
  hiddenContainers,
  hiddenNote,
  hiddenOnNetworks,
  NOTHING_GOING,
  reclaim,
  reclaimLabel,
  usedBytes,
  withVolumeSizes,
} from '@utils/disk-usage';
import { makeContainer, makeVolume } from '../fixtures';

const usageOf = (extra: Partial<DiskUsage> = {}): DiskUsage => ({
  layersBytes: 0,
  images: [],
  containers: [],
  volumes: [],
  cache: [],
  ...extra,
});

const image = (id: string, sizeBytes: number, sharedBytes = 0, containers = 0) => ({
  id,
  parentId: '',
  sizeBytes,
  sharedBytes,
  containers,
});

const pulled = (layers: string[], sizes: number[] = []): ImageLayers => ({ layers, sizes, recover: 'pull' });
const built = (layers: string[], sizes: number[] = []): ImageLayers => ({
  layers,
  sizes,
  recover: 'rebuild',
});

/** Two images sharing a base of 50, with 10 and 20 of their own. */
function pair(recover: { a?: ImageLayers; b?: ImageLayers } = {}) {
  const usage = usageOf({ images: [image('a', 60, 50), image('b', 70, 50)] });
  const layers = new Map<string, ImageLayers>([
    ['a', recover.a ?? pulled(['base', 'la'], [50, 10])],
    ['b', recover.b ?? pulled(['base', 'lb'], [50, 20])],
  ]);
  return diskModel(usage, layers);
}

describe('withVolumeSizes', () => {
  it('joins df sizes in, an unknown one as zero', () => {
    const usage = usageOf({
      volumes: [
        { name: 'data', sizeBytes: 3 * 1024 * 1024, refCount: 1 },
        { name: 'nfs', sizeBytes: null, refCount: null },
      ],
    });
    const out = withVolumeSizes([makeVolume('data'), makeVolume('nfs'), makeVolume('new')], usage);
    expect(out.map((v) => v.sizeMB)).toEqual([3, 0, 0]);
  });

  it('leaves them alone until df has answered', () => {
    const volumes = [makeVolume('data', { sizeMB: 2 })];
    expect(withVolumeSizes(volumes, null)).toBe(volumes);
  });
});

describe('hiddenContainers', () => {
  it('finds what df counts and the listing leaves out', () => {
    const hidden = { id: 'x', name: 'ext', imageId: 'i', rwBytes: 0, volumes: [], networks: [] };
    const listed = { ...hidden, id: 'c1', name: 'svc' };
    const usage = usageOf({ containers: [listed, hidden] });
    expect(hiddenContainers(usage, [makeContainer({ id: 'c1' })])).toEqual([hidden]);
  });
});

describe('hiddenOnNetworks', () => {
  const ext = { id: 'x', name: 'ext', imageId: 'i', rwBytes: 0, volumes: [], networks: ['side', 'both'] };
  const ext2 = { ...ext, id: 'y', name: 'ext2', networks: ['both'] };
  const listed = { ...ext, id: 'c1', name: 'svc', networks: ['mine'] };

  it('names who is on each network, by name, leaving out what the listing has', () => {
    const on = hiddenOnNetworks(usageOf({ containers: [listed, ext, ext2] }), [makeContainer({ id: 'c1' })]);
    expect([...on.keys()].sort()).toEqual(['both', 'side']);
    expect(on.get('both')?.map((c) => c.name)).toEqual(['ext', 'ext2']);
    expect(hiddenNote(on.get('side') ?? [])).toBe('in use by ext, hidden from the listing');
  });

  it('nobody until df has answered', () => {
    expect(hiddenOnNetworks(undefined, []).size).toBe(0);
  });
});

describe('freedImages', () => {
  it('an image alone frees only its own bytes: what it shares stays with the other', () => {
    expect(freedImages(pair(), ['a'])).toEqual({ pull: 10, built: 0, estimated: false, atLeast: false });
  });

  it('counts a shared layer once, when every image holding it goes', () => {
    expect(freedImages(pair(), ['a', 'b'])).toEqual({
      pull: 80,
      built: 0,
      estimated: true,
      atLeast: false,
    });
  });

  it('never counts a layer an image staying holds, used images included', () => {
    const usage = usageOf({ images: [image('a', 60, 50), image('b', 70, 50), image('used', 80, 50, 1)] });
    const layers = new Map([
      ['a', pulled(['base', 'la'], [50, 10])],
      ['b', pulled(['base', 'lb'], [50, 20])],
      ['used', pulled(['base', 'lu'], [50, 30])],
    ]);
    expect(freedImages(diskModel(usage, layers), ['a', 'b'])).toMatchObject({ pull: 30, estimated: false });
  });

  it("is a floor while any image's layers are unread: a holder may be among them", () => {
    const usage = usageOf({ images: [image('a', 60, 50), image('b', 70, 50)] });
    const model = diskModel(usage, new Map([['a', pulled(['base', 'la'], [50, 10])]]));
    expect(freedImages(model, ['a', 'b'])).toEqual({ pull: 10, built: 20, estimated: false, atLeast: true });
  });

  it("isn't a floor for an image sharing nothing", () => {
    const usage = usageOf({ images: [image('a', 60), image('b', 70, 50)] });
    expect(freedImages(diskModel(usage, new Map()), ['a']).atLeast).toBe(false);
  });

  it('an unaligned image adds no weight of its own, but still holds the layer', () => {
    const model = pair({ a: pulled(['base', 'la'], [50]) });
    expect(model.weights.get('base')).toBe(50);
    expect(freedImages(model, ['b'])).toMatchObject({ pull: 20, estimated: false });
    expect(freedImages(model, ['a', 'b'])).toMatchObject({ pull: 80, estimated: true });
  });

  it('counts no shared bytes when no holder lines up', () => {
    const model = pair({ a: pulled(['base', 'la'], [1]), b: pulled(['base', 'lb'], [2]) });
    expect(freedImages(model, ['a', 'b'])).toMatchObject({ pull: 30, estimated: false });
  });

  it('scales a history that overstates to the shared size df reports', () => {
    const usage = usageOf({ images: [image('a', 60, 50), image('b', 70, 50)] });
    const layers = new Map([
      ['a', pulled(['base', 'la'], [100, 10])],
      ['b', pulled(['base', 'lb'], [100, 20])],
    ]);
    expect(diskModel(usage, layers).weights.get('base')).toBe(50);
  });

  it('counts a shared layer across several images once, and closes on what they share', () => {
    const usage = usageOf({
      images: [image('a', 60, 50), image('b', 70, 50), image('c', 80, 50)],
    });
    const layers = new Map([
      ['a', pulled(['base', 'la'], [50, 10])],
      ['b', pulled(['base', 'lb'], [50, 20])],
      ['c', pulled(['base', 'lc'], [50, 30])],
    ]);
    // Docker's own figure would be 60 (10 + 20 + 30), missing the base entirely.
    expect(freedImages(diskModel(usage, layers), ['a', 'b', 'c']).pull).toBe(110);
  });

  it('a shared layer with any built holder is built: the cache may hold it', () => {
    const model = pair({ b: built(['base', 'lb'], [50, 20]) });
    expect(freedImages(model, ['a', 'b'])).toMatchObject({ pull: 10, built: 70 });
  });

  it("counts an image whose recovery isn't known as built", () => {
    const usage = usageOf({ images: [image('a', 60)] });
    expect(freedImages(diskModel(usage, new Map()), ['a'])).toMatchObject({ pull: 0, built: 60 });
  });

  it('is a floor for an image df has not counted yet', () => {
    expect(freedImages(pair(), ['new'])).toMatchObject({ pull: 0, built: 0, atLeast: true });
  });
});

describe('reclaim', () => {
  const cached = (shared: number, free: number, inUse = 0) => [
    { id: 'held', sizeBytes: shared, shared: true, inUse: false },
    { id: 'free', sizeBytes: free, shared: false, inUse: false },
    { id: 'busy', sizeBytes: inUse, shared: false, inUse: true },
  ];

  it('adds writable layers and volumes exactly, and ignores what stays', () => {
    const usage = usageOf({
      containers: [
        { id: 'c', name: 'c', imageId: '', rwBytes: 5, volumes: [], networks: [] },
        { id: 'd', name: 'd', imageId: '', rwBytes: 500, volumes: [], networks: [] },
      ],
      volumes: [
        { name: 'v', sizeBytes: 7, refCount: 0 },
        { name: 'w', sizeBytes: 700, refCount: 0 },
      ],
    });
    expect(
      reclaim(diskModel(usage, new Map()), { ...NOTHING_GOING, containers: ['c'], volumes: ['v'] }),
    ).toEqual({ bytes: 12, upTo: 0, estimated: false, atLeast: false });
  });

  it("is a floor with a volume whose size isn't known", () => {
    const usage = usageOf({ volumes: [{ name: 'nfs', sizeBytes: null, refCount: null }] });
    expect(reclaim(diskModel(usage, new Map()), { ...NOTHING_GOING, volumes: ['nfs'] }).atLeast).toBe(true);
  });

  describe('a built image against the cache', () => {
    const model = (shared: number) =>
      diskModel(
        usageOf({ images: [image('app', 100)], cache: cached(shared, 30, 9) }),
        new Map([['app', built(['l'], [100])]]),
      );

    it('without the cache, counts only what the cache can hold no more of', () => {
      expect(reclaim(model(40), { ...NOTHING_GOING, images: ['app'] })).toMatchObject({
        bytes: 60,
        upTo: 40,
      });
    });

    it('frees nothing yet when the cache holds as much as it weighs', () => {
      expect(reclaim(model(400), { ...NOTHING_GOING, images: ['app'] })).toMatchObject({
        bytes: 0,
        upTo: 100,
      });
    });

    it('with the cache, counts it all once, never the held records again', () => {
      expect(reclaim(model(40), { ...NOTHING_GOING, images: ['app'], cache: true })).toMatchObject({
        bytes: 130,
        upTo: 0,
      });
    });
  });

  it('counts a pulled image in full whatever the cache holds', () => {
    const m = diskModel(
      usageOf({ images: [image('pg', 100)], cache: cached(400, 0) }),
      new Map([['pg', pulled(['l'], [100])]]),
    );
    expect(reclaim(m, { ...NOTHING_GOING, images: ['pg'] })).toMatchObject({ bytes: 100, upTo: 0 });
  });

  it('the cache alone frees only what nothing holds', () => {
    const m = diskModel(usageOf({ cache: cached(40, 30, 9) }), new Map());
    expect(reclaim(m, { ...NOTHING_GOING, cache: true }).bytes).toBe(30);
  });
});

describe('usedBytes', () => {
  it('adds layers, the cache nothing holds, writable layers and volumes; SizeRootFs never', () => {
    const usage = usageOf({
      layersBytes: 1000,
      containers: [{ id: 'c', name: 'c', imageId: '', rwBytes: 5, volumes: [], networks: [] }],
      volumes: [
        { name: 'v', sizeBytes: 7, refCount: 0 },
        { name: 'nfs', sizeBytes: null, refCount: null },
      ],
      cache: [
        { id: 'a', sizeBytes: 30, shared: false, inUse: false },
        { id: 'b', sizeBytes: 400, shared: true, inUse: false },
        { id: 'c', sizeBytes: 500, shared: false, inUse: true },
      ],
    });
    expect(usedBytes(diskModel(usage, new Map()))).toBe(1042);
  });

  it("doesn't fall when an image's bytes merely move to the cache", () => {
    const before = usageOf({
      layersBytes: 100,
      cache: [{ id: 'r', sizeBytes: 100, shared: true, inUse: false }],
    });
    const after = usageOf({
      layersBytes: 0,
      cache: [{ id: 'r', sizeBytes: 100, shared: false, inUse: false }],
    });
    expect(usedBytes(diskModel(after, new Map()))).toBe(usedBytes(diskModel(before, new Map())));
  });
});

describe('reclaimLabel', () => {
  const mib = 1024 * 1024;
  it.each([
    [{ bytes: 5 * mib, upTo: 0, estimated: false, atLeast: false }, '5 MiB'],
    [{ bytes: 5 * mib, upTo: 0, estimated: true, atLeast: false }, '~5 MiB'],
    [{ bytes: 5 * mib, upTo: 0, estimated: true, atLeast: true }, '≥5 MiB'],
  ])('%j is %s', (r, label) => {
    expect(reclaimLabel(r)).toBe(label);
  });
});

import { describe, it, expect, vi } from 'vitest';
import { dockerode } from '@docker/client';
import { pruneBuildCache, toDiskUsage } from '@docker/disk';

vi.mock('@docker/client', () => ({
  dockerode: { modem: { dial: vi.fn() } },
}));

describe('toDiskUsage', () => {
  it('reads each kind from the shape the daemon sends', () => {
    const usage = toDiskUsage({
      LayersSize: 1000,
      Images: [{ Id: 'sha256:a', ParentId: 'sha256:p', Size: 300, SharedSize: 100, Containers: 1 }],
      Containers: [
        {
          Id: 'c1',
          Names: ['/db'],
          ImageID: 'sha256:a',
          SizeRw: 40,
          Mounts: [{ Type: 'volume', Name: 'data' }, { Type: 'bind' }],
          NetworkSettings: { Networks: { app: {} } },
        },
      ],
      Volumes: [{ Name: 'data', UsageData: { Size: 7, RefCount: 1 } }],
      BuildCache: [{ ID: 'r1', Size: 9, Shared: true, InUse: false }],
    });
    expect(usage).toEqual({
      layersBytes: 1000,
      images: [{ id: 'sha256:a', parentId: 'sha256:p', sizeBytes: 300, sharedBytes: 100, containers: 1 }],
      containers: [
        {
          id: 'c1',
          name: 'db',
          imageId: 'sha256:a',
          rwBytes: 40,
          volumes: ['data'],
          networks: ['app'],
        },
      ],
      volumes: [{ name: 'data', sizeBytes: 7, refCount: 1 }],
      cache: [{ id: 'r1', sizeBytes: 9, shared: true, inUse: false }],
    });
  });

  it('takes an absent LayersSize as zero and null lists as empty', () => {
    expect(toDiskUsage({ Images: null, Containers: null, Volumes: null, BuildCache: null })).toEqual({
      layersBytes: 0,
      images: [],
      containers: [],
      volumes: [],
      cache: [],
    });
  });

  it("keeps a volume's unknown size unknown, not zero", () => {
    const { volumes } = toDiskUsage({
      Volumes: [
        { Name: 'nfs', UsageData: { Size: -1, RefCount: -1 } },
        { Name: 'plugin', UsageData: null },
      ],
    });
    expect(volumes).toEqual([
      { name: 'nfs', sizeBytes: null, refCount: null },
      { name: 'plugin', sizeBytes: null, refCount: null },
    ]);
  });

  it("takes /images/json's -1 for shared size and container count as none", () => {
    const { images } = toDiskUsage({ Images: [{ Id: 'a', Size: 5, SharedSize: -1, Containers: -1 }] });
    expect(images[0]).toMatchObject({ sharedBytes: 0, containers: 0, parentId: '' });
  });

  it('ignores what it does not use: per-type totals and the oddly named parents key', () => {
    const raw = {
      ImageUsage: { Reclaimable: 9 },
      BuildCache: [{ ID: 'r', Size: 1, ' Parents': ['x'] }],
    };
    expect(toDiskUsage(raw as never).cache).toEqual([{ id: 'r', sizeBytes: 1, shared: false, inUse: false }]);
  });
});

describe('pruneBuildCache', () => {
  const dial = vi.mocked(dockerode.modem.dial);

  it('asks for all of it: dockerode drops the options of its own pruneBuilder', async () => {
    dial.mockImplementation((_opts: unknown, cb: (err: unknown) => void) => cb(null));
    await pruneBuildCache();
    expect(dial.mock.calls[0][0]).toMatchObject({
      path: '/build/prune?',
      method: 'POST',
      options: { all: true },
    });
  });

  it('never narrows it: an id filter would not select, and takes the lot', async () => {
    dial.mockImplementation((_opts: unknown, cb: (err: unknown) => void) => cb(null));
    await pruneBuildCache();
    expect(dial.mock.calls[0][0].options).not.toHaveProperty('filters');
  });

  it('says what failed', async () => {
    dial.mockImplementation((_opts: unknown, cb: (err: unknown) => void) => cb(new Error('busy')));
    await expect(pruneBuildCache()).rejects.toThrow('Failed to clear the build cache: busy');
  });
});

import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as containersApi from '@docker/containers';
import * as diskApi from '@docker/disk';
import * as imagesApi from '@docker/images';
import * as networksApi from '@docker/networks';
import * as volumesApi from '@docker/volumes';
import { removeAll, runCleanup } from '@docker/cascade';
import type { CleanupPlan } from '@utils/cleanup';
import type { RemovalTargets } from '@utils/deletion';

vi.mock('@docker/containers');
vi.mock('@docker/images');
vi.mock('@docker/networks');
vi.mock('@docker/volumes');
vi.mock('@docker/disk');

const a = { id: 'c-a', name: 'a' };
const b = { id: 'c-b', name: 'b' };

const everything: RemovalTargets = {
  stop: [[a], [b]],
  containers: [a, b],
  anonymousVolumes: true,
  networks: [{ id: 'n1', name: 'net' }],
  volumes: ['data'],
  images: [{ name: 'img:1', refs: ['img:1', 'sha256:x'], whole: true }],
};

let order: string[];

beforeEach(() => {
  vi.resetAllMocks();
  order = [];
  vi.mocked(containersApi.stopContainer).mockImplementation(async (id) => {
    order.push(`stop ${id}`);
  });
  vi.mocked(containersApi.removeContainer).mockImplementation(async (id) => {
    order.push(`rm ${id}`);
  });
  vi.mocked(networksApi.removeNetwork).mockImplementation(async (id) => {
    order.push(`network ${id}`);
  });
  vi.mocked(volumesApi.removeVolume).mockImplementation(async (name) => {
    order.push(`volume ${name}`);
  });
  vi.mocked(imagesApi.removeImageRefs).mockImplementation(async (refs) => {
    order.push(`image ${refs.join(' ')}`);
  });
  vi.mocked(diskApi.pruneBuildCache).mockImplementation(async () => {
    order.push('cache');
  });
});

describe('removeAll', () => {
  it('stops, then removes containers, networks, volumes, images, in that order', async () => {
    await removeAll(everything);
    expect(order).toEqual([
      'stop c-a',
      'stop c-b',
      'rm c-a',
      'rm c-b',
      'network n1',
      'volume data',
      'image img:1 sha256:x',
    ]);
  });

  it('takes anonymous volumes only when asked', async () => {
    await removeAll({ ...everything, anonymousVolumes: false });
    expect(containersApi.removeContainer).toHaveBeenCalledWith('c-a', { volumes: false, force: true });
    await removeAll(everything);
    expect(containersApi.removeContainer).toHaveBeenCalledWith('c-a', { volumes: true, force: true });
  });

  it('forces only what it stops: one the poll called stopped is refused if it has started since', async () => {
    await removeAll({ ...everything, stop: [[a]] });
    expect(order.slice(0, 3)).toEqual(['stop c-a', 'rm c-a', 'rm c-b']);
    expect(containersApi.removeContainer).toHaveBeenCalledWith('c-a', { volumes: true, force: true });
    expect(containersApi.removeContainer).toHaveBeenCalledWith('c-b', { volumes: true, force: false });
    expect(containersApi.stopContainer).not.toHaveBeenCalledWith('c-b');
  });

  it('removes containers one at a time, so rm -v sees what still mounts a shared volume', async () => {
    let inFlight = 0;
    let most = 0;
    vi.mocked(containersApi.removeContainer).mockImplementation(async () => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise<void>((r) => setImmediate(r));
      inFlight--;
    });
    await removeAll(everything);
    expect(most).toBe(1);
  });

  it('once a container fails to go, networks and images stay; the rest still runs', async () => {
    vi.mocked(containersApi.removeContainer).mockImplementation(async (id) => {
      if (id === 'c-a') throw new Error('stuck');
    });
    vi.mocked(volumesApi.removeVolume).mockRejectedValue(new Error('in use'));
    await expect(removeAll(everything)).rejects.toThrow("Couldn't remove a, data — stuck");
    expect(containersApi.removeContainer).toHaveBeenCalledWith('c-b', { volumes: true, force: true });
    expect(volumesApi.removeVolume).toHaveBeenCalledWith('data');
    expect(networksApi.removeNetwork).not.toHaveBeenCalled();
    expect(imagesApi.removeImageRefs).not.toHaveBeenCalled();
  });

  it('carries on past a failure that takes no container with it', async () => {
    vi.mocked(networksApi.removeNetwork).mockRejectedValue(new Error('active endpoints'));
    await expect(removeAll(everything)).rejects.toThrow("Couldn't remove net — active endpoints");
    expect(volumesApi.removeVolume).toHaveBeenCalledWith('data');
    expect(imagesApi.removeImageRefs).toHaveBeenCalled();
  });

  it('says whose failure it is when told', async () => {
    vi.mocked(networksApi.removeNetwork).mockRejectedValue(new Error('active endpoints'));
    await expect(removeAll(everything, 'Stack shop')).rejects.toThrow(
      "Stack shop: couldn't remove net — active endpoints",
    );
  });
});

describe('runCleanup', () => {
  const step = (key: string, id: string, name: string, requires: string[] = []) => ({
    key,
    id,
    name,
    requires,
  });
  const plan = (extra: Partial<CleanupPlan> = {}): CleanupPlan => ({
    containers: [step('c:a', 'a', 'old'), step('c:b', 'b', 'older')],
    networks: [step('n:net', 'net-id', 'net')],
    volumes: [step('v:data', 'data', 'data', ['a'])],
    images: [
      { ...step('i:child', 'child', 'child:1', ['b']), refs: ['child:1', 'child'] },
      { ...step('i:parent', 'parent', 'parent:1'), refs: ['parent'] },
    ],
    cache: true,
    rows: [],
    blocked: [],
    left: [],
    ...extra,
  });

  it('takes containers, networks, volumes, images in order, and the cache last', async () => {
    const result = await runCleanup(plan());
    expect(order).toEqual([
      'rm a',
      'rm b',
      'network net-id',
      'volume data',
      'image child:1 child',
      'image parent',
      'cache',
    ]);
    expect(result.failed).toEqual([]);
    expect(result.skipped).toEqual([]);
    expect(result.removed).toEqual(['c:a', 'c:b', 'n:net', 'v:data', 'i:child', 'i:parent', 'cache']);
  });

  it('never forces a container and never asks for -v', async () => {
    await runCleanup(plan());
    expect(containersApi.removeContainer).toHaveBeenCalledWith('a', { force: false });
    expect(containersApi.stopContainer).not.toHaveBeenCalled();
  });

  it('leaves the cache alone unless selected', async () => {
    await runCleanup(plan({ cache: false }));
    expect(diskApi.pruneBuildCache).not.toHaveBeenCalled();
  });

  it("skips only what needed a container that wouldn't go; the rest still run", async () => {
    vi.mocked(containersApi.removeContainer).mockImplementation(async (id) => {
      if (id === 'a') throw new Error('is running');
      order.push(`rm ${id}`);
    });
    const result = await runCleanup(plan());
    expect(result.failed).toEqual([{ key: 'c:a', name: 'old', reason: 'is running' }]);
    expect(result.skipped).toEqual([{ key: 'v:data', name: 'data', reason: "old couldn't go" }]);
    expect(volumesApi.removeVolume).not.toHaveBeenCalled();
    expect(order).toEqual(['rm b', 'network net-id', 'image child:1 child', 'image parent', 'cache']);
  });

  it('reports a failed image and still clears the cache', async () => {
    vi.mocked(imagesApi.removeImageRefs).mockImplementation(async (refs) => {
      if (refs.includes('child')) throw new Error('conflict');
    });
    const result = await runCleanup(plan());
    expect(result.failed).toEqual([{ key: 'i:child', name: 'child:1', reason: 'conflict' }]);
    expect(diskApi.pruneBuildCache).toHaveBeenCalled();
  });

  it('reports a failed prune as the cache', async () => {
    vi.mocked(diskApi.pruneBuildCache).mockRejectedValue(new Error('builder busy'));
    const { failed } = await runCleanup(plan());
    expect(failed).toEqual([{ key: 'cache', name: 'build cache', reason: 'builder busy' }]);
  });
});

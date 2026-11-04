import { describe, it, expect } from 'vitest';
import type { ContainerInfo, ContainerLink, ContainerUser, DeleteWorld, DiskUsage } from '@models/docker';
import {
  alsoFor,
  blockedReason,
  breaksStayers,
  imageRemovalSteps,
  inUseReason,
  leftovers,
  removalContainers,
  removalOf,
  removalTargets,
  settleRemoval,
  usageOf,
} from '@utils/deletion';
import { diskModel } from '@utils/disk-usage';
import { groupIntoStacks, type Stack } from '@utils/stacks';
import { makeContainer, makeImage, makeNetwork, makeVolume } from '../fixtures';

const ANON = 'a'.repeat(64);
const SHARED_ANON = 'b'.repeat(64);

const user = (c: ContainerInfo): ContainerUser => ({
  id: c.id,
  name: c.name,
  status: c.status,
  exitCode: c.exitCode,
});
const volumeUser = (c: ContainerInfo) => ({ ...user(c), destination: '/d', rw: true });
const networkUser = (c: ContainerInfo) => ({ ...user(c), ip: '', aliases: [] });

const stopped = (extra: Partial<ContainerInfo>): ContainerInfo =>
  makeContainer({ status: 'exited', ...extra });

const web = stopped({ id: 'c-web', name: 'web', imageId: 'sha256:web', imageName: 'web:1' });
const other = stopped({ id: 'c-other', name: 'other', imageId: 'sha256:other', imageName: 'other:1' });

function worldWith(extra: Partial<DeleteWorld> = {}): DeleteWorld {
  return { containers: [web, other], images: [], volumes: [], networks: [], ...extra };
}

describe('usageOf', () => {
  it('free, used only by stopped ones, or held', () => {
    expect(usageOf([])).toBe('free');
    expect(usageOf([{ status: 'exited' }, { status: 'created' }, { status: 'dead' }])).toBe('stopped');
    expect(usageOf([{ status: 'exited' }, { status: 'running' }])).toBe('running');
    expect(usageOf([{ status: 'paused' }])).toBe('running');
    expect(usageOf([{ status: 'restarting' }])).toBe('running');
  });

  it('a container on its way out can not be taken along either', () => {
    expect(usageOf([{ status: 'removing' }])).toBe('running');
  });
});

describe('inUseReason', () => {
  it('names the running users, once each, and ignores stopped ones', () => {
    const running = makeContainer({ id: 'r', name: 'run' });
    expect(inUseReason([user(web)])).toBeNull();
    expect(inUseReason([user(running), user(running), user(web)])).toBe('in use by running run');
  });
});

describe('breaksStayers', () => {
  const links = (relation: ContainerLink['relation'], c: ContainerInfo): ContainerLink[] => [
    { relation, container: user(c), target: c.name },
  ];

  it('finds a container staying that runs in the network of one going', () => {
    const host = stopped({ id: 'h', name: 'host', links: links('shares-network', web) });
    expect(breaksStayers([host]).map((b) => b.stayer)).toEqual(['web']);
  });

  it('is fine when the one running inside goes too', () => {
    const host = stopped({ id: 'h', name: 'host', links: links('shares-network', web) });
    expect(breaksStayers([host, web])).toEqual([]);
  });

  it('volumes-from is safe, and depends_on only a note: neither breaks', () => {
    const lender = stopped({ id: 'l', name: 'lender', links: links('lends-volumes', web) });
    const needed = stopped({ id: 'n', name: 'needed', links: links('needed-by', web) });
    expect(breaksStayers([lender, needed])).toEqual([]);
  });
});

describe('blockedReason', () => {
  it('a running user blocks; stopped ones do not', () => {
    const running = makeContainer({ id: 'r', name: 'run' });
    expect(blockedReason([user(running)], worldWith())).toBe('in use by running run');
    expect(blockedReason([user(web)], worldWith())).toBeNull();
  });

  it('a stopped user blocks when taking it would break a container that stays', () => {
    const lender = stopped({
      id: 'l',
      name: 'lender',
      links: [{ relation: 'shares-network', container: user(web), target: 'web' }],
    });
    expect(blockedReason([user(lender)], worldWith({ containers: [lender, web] }))).toBe(
      'web runs in its network',
    );
  });
});

describe('settleRemoval', () => {
  it('takes out what would break a stayer, and says why', () => {
    const stayer = stopped({ id: 's', name: 'stayer' });
    const lender = stopped({
      id: 'l',
      name: 'lender',
      links: [{ relation: 'shares-network', container: user(stayer), target: 'stayer' }],
    });
    const { removal, blocked } = settleRemoval(removalOf([lender, web]));
    expect(removal.containers.map((c) => c.name)).toEqual(['web']);
    expect(blocked).toEqual([{ name: 'lender', reason: 'stayer runs in its network' }]);
  });

  it('what stays because it was blocked can in turn block another', () => {
    const top = stopped({ id: 't', name: 'top' });
    // mid runs in low's network; top, staying, runs in mid's.
    const mid = stopped({
      id: 'm',
      name: 'mid',
      links: [{ relation: 'shares-network', container: user(top), target: 'top' }],
    });
    const low = stopped({
      id: 'o',
      name: 'low',
      links: [{ relation: 'shares-network', container: user(mid), target: 'mid' }],
    });
    const { removal, blocked } = settleRemoval(removalOf([mid, low]));
    expect(removal.containers).toEqual([]);
    expect(blocked.map((b) => b.name).sort()).toEqual(['low', 'mid']);
  });

  it('blocks a whole stack for any member, and names the stack', () => {
    const stayer = stopped({ id: 's', name: 'stayer' });
    const member = stopped({
      id: 'p-1',
      name: 'p-1',
      labels: { 'com.docker.compose.project': 'p' },
      links: [{ relation: 'shares-network', container: user(stayer), target: 'stayer' }],
    });
    const [stack] = groupIntoStacks([member]);
    const { removal, blocked } = settleRemoval({ stacks: [stack], containers: [] });
    expect(removal.stacks).toEqual([]);
    expect(blocked).toEqual([{ name: 'p', reason: 'stayer runs in its network' }]);
  });

  it('a lone container already being removed is blocked', () => {
    const going = stopped({ id: 'g', name: 'going', status: 'removing' });
    expect(settleRemoval(removalOf([going])).blocked).toEqual([
      { name: 'going', reason: 'already being removed' },
    ]);
  });
});

describe('leftovers, for lone containers', () => {
  it('takes an anonymous volume only it mounts; keeps one another mounts', () => {
    const left = leftovers(
      removalOf([web]),
      worldWith({
        volumes: [
          makeVolume(ANON, { anonymous: true, users: [volumeUser(web)] }),
          makeVolume(SHARED_ANON, { anonymous: true, users: [volumeUser(web), volumeUser(other)] }),
        ],
      }),
    );
    expect(left.anonymous.map((v) => v.name)).toEqual([ANON]);
  });

  it('a stopped outsider counts as a user', () => {
    const left = leftovers(
      removalOf([web]),
      worldWith({ volumes: [makeVolume('data', { users: [volumeUser(web), volumeUser(other)] })] }),
    );
    expect(left.volumes).toEqual([]);
  });

  it('keeps named volumes and networks apart from the anonymous: they are a separate choice', () => {
    const left = leftovers(
      removalOf([web]),
      worldWith({
        volumes: [makeVolume('data', { users: [volumeUser(web)] })],
        networks: [makeNetwork('mine', { users: [networkUser(web)] })],
      }),
    );
    expect(left.anonymous).toEqual([]);
    expect(left.volumes.map((v) => v.name)).toEqual(['data']);
    expect(left.networks.map((n) => n.name)).toEqual(['mine']);
    const plain = removalTargets(removalOf([web]), left);
    expect(plain.volumes).toEqual([]);
    expect(plain.networks).toEqual([]);
    const named = removalTargets(removalOf([web]), left, { named: true });
    expect(named.volumes).toEqual(['data']);
    expect(named.networks.map((n) => n.name)).toEqual(['mine']);
  });

  it('never takes a built-in network, nor anything nothing going uses', () => {
    const left = leftovers(
      removalOf([web]),
      worldWith({
        volumes: [makeVolume('idle')],
        networks: [makeNetwork('bridge', { builtin: true, users: [networkUser(web)] }), makeNetwork('idle')],
      }),
    );
    expect(left.networks).toEqual([]);
    expect(left.volumes).toEqual([]);
  });
});

describe('leftovers, with a container hidden from the listing', () => {
  const usage = (networks: string[]): DiskUsage => ({
    layersBytes: 0,
    images: [],
    containers: [{ id: 'x', name: 'ext', imageId: '', rwBytes: 0, volumes: [], networks }],
    volumes: [],
    cache: [],
  });
  const seeing = (world: DeleteWorld, networks: string[]): DeleteWorld => ({
    ...world,
    disk: diskModel(usage(networks), new Map()),
  });

  it("keeps a lone container's network that the hidden one is on", () => {
    const world = worldWith({ networks: [makeNetwork('mine', { users: [networkUser(web)] })] });
    expect(leftovers(removalOf([web]), world).networks.map((n) => n.name)).toEqual(['mine']);
    expect(leftovers(removalOf([web]), seeing(world, ['mine'])).networks).toEqual([]);
    expect(leftovers(removalOf([web]), seeing(world, ['elsewhere'])).networks).toHaveLength(1);
  });

  it("keeps a stack's network that the hidden one is on, and counts it as shared", () => {
    const db = stopped({
      id: 'c-db',
      name: 'db',
      compose: { project: 'shop', service: 'db', configFiles: [], dependsOn: [], oneoff: false },
    });
    const stack = { id: 'shop', services: [db] } as Stack;
    const net = makeNetwork('shop_default', { stack: 'shop', users: [networkUser(db)] });
    const world = worldWith({ containers: [db], networks: [net] });
    const removal = { stacks: [stack], containers: [] };
    expect(leftovers(removal, world).stackNetworks.map((n) => n.name)).toEqual(['shop_default']);
    const left = leftovers(removal, seeing(world, ['shop_default']));
    expect(left.stackNetworks).toEqual([]);
    expect(left.shared).toBe(1);
  });
});

describe('leftovers, for images', () => {
  const imageOf = (tags: string[], users: ContainerInfo[], id = 'sha256:web') =>
    makeImage(id, tags, { users: users.map(user), inUse: users.length > 0 });

  it('one tag: the image, by ID', () => {
    const left = leftovers(removalOf([web]), worldWith({ images: [imageOf(['web:1'], [web])] }));
    expect(left.images).toEqual([{ name: 'web:1', refs: ['sha256:web'], whole: true }]);
  });

  it('kept while anything else uses it, stopped included', () => {
    const twin = stopped({ id: 'c-twin', name: 'twin', imageId: 'sha256:web', imageName: 'web:1' });
    const left = leftovers(removalOf([web]), worldWith({ images: [imageOf(['web:1'], [web, twin])] }));
    expect(left.images).toEqual([]);
  });

  it('several tags: only the one it was created from', () => {
    const left = leftovers(
      removalOf([web]),
      worldWith({ images: [imageOf(['web:1', 'web:stable'], [web])] }),
    );
    expect(left.images).toEqual([{ name: 'web:1', refs: ['web:1'], whole: false }]);
  });

  it('several tags, every one used: the whole image', () => {
    const twin = stopped({ id: 'c-twin', name: 'twin', imageId: 'sha256:web', imageName: 'web:stable' });
    const left = leftovers(
      removalOf([web, twin]),
      worldWith({ images: [imageOf(['web:1', 'web:stable'], [web, twin])] }),
    );
    expect(left.images).toEqual([{ name: 'web:1', refs: ['web:1', 'sha256:web'], whole: true }]);
  });

  it('a tag that moved to a newer image is never touched', () => {
    // Created from web:1, which now names another image: this one carries only its other tags.
    const left = leftovers(
      removalOf([web]),
      worldWith({
        images: [
          imageOf(['web:old', 'web:older'], [web]),
          makeImage('sha256:new', ['web:1'], { users: [], inUse: false }),
        ],
      }),
    );
    expect(left.images).toEqual([]);
  });

  it('matches a tag however the container named it', () => {
    const bare = stopped({
      id: 'c-bare',
      name: 'bare',
      imageId: 'sha256:web',
      imageName: 'docker.io/library/web',
    });
    const left = leftovers(
      removalOf([bare]),
      worldWith({ images: [imageOf(['web:latest', 'web:2'], [bare])] }),
    );
    expect(left.images).toEqual([{ name: 'web:latest', refs: ['web:latest'], whole: false }]);
  });
});

describe('leftovers, for a stack', () => {
  const project = (extra: Partial<ContainerInfo>): ContainerInfo =>
    makeContainer({ labels: { 'com.docker.compose.project': 'p' }, ...extra });
  const db = project({ id: 'c-db', name: 'p-db-1', compose: compose('db') });
  const api = project({ id: 'c-api', name: 'p-api-1', compose: compose('api', ['db']) });
  function compose(service: string, dependsOn: string[] = []) {
    return { project: 'p', service, configFiles: [], dependsOn, oneoff: false };
  }
  const outsider = stopped({ id: 'c-out', name: 'outsider' });
  const [stack] = groupIntoStacks([db, api]) as [Stack];
  const removal = { stacks: [stack], containers: [] };

  const world = worldWith({
    containers: [db, api, outsider],
    volumes: [
      makeVolume('p_data', { stack: 'p', users: [volumeUser(db)] }),
      makeVolume('p_cache', { stack: 'p' }),
      makeVolume('p_shared', { stack: 'p', users: [volumeUser(outsider)] }),
      makeVolume('external', { users: [volumeUser(db)] }),
      makeVolume(ANON, { anonymous: true, users: [volumeUser(db)] }),
    ],
    networks: [
      makeNetwork('p_default', { users: [networkUser(db)] }),
      makeNetwork('p_front', { stack: 'p', users: [networkUser(api), networkUser(outsider)] }),
    ],
  });

  it('takes its own networks and volumes, keeps what others use, and counts it', () => {
    const left = leftovers(removal, world);
    expect(left.stackNetworks.map((n) => n.name)).toEqual(['p_default']);
    expect(left.stackVolumes.map((v) => v.name)).toEqual(['p_data', 'p_cache']);
    expect(left.anonymous.map((v) => v.name)).toEqual([ANON]);
    expect(left.shared).toBe(2);
  });

  it('never takes a volume it mounts but did not create', () => {
    const left = leftovers(removal, world);
    expect(left.volumes).toEqual([]);
    const all = removalTargets(removal, left, { volumes: true, images: true, named: true });
    expect(all.volumes).toEqual(['p_data', 'p_cache']);
  });

  it('down keeps every volume; its network goes with any pick', () => {
    const plain = removalTargets(removal, leftovers(removal, world));
    expect(plain.networks.map((n) => n.name)).toEqual(['p_default']);
    expect(plain.volumes).toEqual([]);
    expect(plain.anonymousVolumes).toBe(false);
    expect(plain.images).toEqual([]);
  });

  it('stops dependents first, and what is stopped not at all', () => {
    const plain = removalTargets(removal, leftovers(removal, world));
    expect(plain.stop.map((w) => w.map((m) => m.name))).toEqual([['p-api-1'], ['p-db-1']]);
    const idle = stopped({ id: 'c-idle', name: 'idle' });
    expect(removalTargets(removalOf([idle]), leftovers(removalOf([idle]), world)).stop).toEqual([]);
  });

  it('a marked stack and its marked service take that container once', () => {
    expect(
      removalContainers({ stacks: [stack], containers: [db] })
        .map((c) => c.id)
        .sort(),
    ).toEqual(['c-api', 'c-db']);
  });
});

describe('imageRemovalSteps', () => {
  it('deletes by ID with one tag or none', () => {
    expect(imageRemovalSteps('sha256:x', [])).toEqual(['sha256:x']);
    expect(imageRemovalSteps('sha256:x', ['a:1'])).toEqual(['sha256:x']);
  });

  it('untags all but one by name first: by ID alone the daemon wants force', () => {
    expect(imageRemovalSteps('sha256:x', ['a:1', 'a:2', 'b:1'])).toEqual(['a:1', 'a:2', 'sha256:x']);
  });
});

describe('alsoFor', () => {
  it('names only the listings the targets change', () => {
    expect(alsoFor({})).toEqual({});
    expect(alsoFor({ containers: [web] })).toEqual({ containers: true });
    expect(alsoFor({ anonymousVolumes: true })).toEqual({ volumes: true });
    expect(alsoFor({ volumes: ['x'] })).toEqual({ volumes: true });
    expect(alsoFor({ networks: [{ id: 'n', name: 'n' }] })).toEqual({ networks: true });
    expect(alsoFor({ images: [{ name: 'i', refs: ['i'], whole: true }] })).toEqual({ images: true });
  });
});

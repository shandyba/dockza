import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as containersApi from '@docker/containers';
import * as imagesApi from '@docker/images';
import * as networksApi from '@docker/networks';
import * as stacksApi from '@docker/stacks';
import * as volumesApi from '@docker/volumes';
import type { ContainerInfo, ContainerUser, DeleteWorld, ImageInfo, VolumeInfo } from '@models/docker';
import { classifyCleanup } from '@utils/cleanup';
import { removalOf } from '@utils/deletion';
import { diskModel } from '@utils/disk-usage';
import { groupIntoStacks, NO_STACK, type Stack } from '@utils/stacks';
import type { ActionDialog } from '@ui/containers/confirm-dialog';
import {
  containerCleanupDialog,
  imageDialog,
  isBlocked,
  markedDialog,
  removalDialog,
  rowDialog,
  stackCleanupDialog,
  stackDialog,
  reclaimDialog,
  stopRemovalChoices,
  type DeleteKind,
  type DeleteOutcome,
} from '@ui/delete-dialogs';
import { makeContainer, makeImage, makeNetwork, makeVolume } from '../fixtures';

// Nothing reaches a daemon: the docker layers below the cascade are recorded no-ops.
vi.mock('@docker/containers');
vi.mock('@docker/images');
vi.mock('@docker/networks');
vi.mock('@docker/volumes');
vi.mock('@docker/stacks');
vi.mock('@docker/disk');

const ANON = 'a'.repeat(64);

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
const live = makeContainer({ id: 'c-live', name: 'live', imageId: 'sha256:live', imageName: 'live:1' });

const anon = makeVolume(ANON, { anonymous: true, users: [volumeUser(web)], inUse: true });
const named = makeVolume('data', { users: [volumeUser(web)], inUse: true });
const net = makeNetwork('mine', { users: [networkUser(web)], inUse: true });
const webImage = makeImage('sha256:web', ['web:1'], { users: [user(web)], inUse: true });

const world: DeleteWorld = {
  containers: [web, live],
  images: [webImage],
  volumes: [anon, named],
  networks: [net],
};

function dialog(outcome: DeleteOutcome): ActionDialog {
  if (isBlocked(outcome)) throw new Error(outcome.blocked);
  return outcome;
}
const keys = (d: ActionDialog) => d.choices.map((c) => c.key);
const choice = (d: ActionDialog, key: string) => {
  const c = d.choices.find((x) => x.key === key);
  if (!c) throw new Error(`no choice ${key}`);
  return c;
};

beforeEach(() => vi.resetAllMocks());

describe('removalDialog on one container', () => {
  it('offers y, v, i, a, each saying what it takes', () => {
    const d = dialog(removalDialog(removalOf([web]), world));
    expect(d.title).toBe('Remove container?');
    expect(keys(d)).toEqual(['y', 'v', 'i', 'a']);
    expect(choice(d, 'y').detail).toBe('remove 1 container · keep volumes, images, networks');
    expect(choice(d, 'v').detail).toBe('also delete its 1 anonymous volume');
    expect(choice(d, 'i').detail).toBe('also delete image web:1');
    expect(choice(d, 'a').detail).toBe('also delete 1 named volume, 1 anonymous volume, 1 network, 1 image');
  });

  it('y touches no data: only the container', async () => {
    const d = dialog(removalDialog(removalOf([web]), world));
    expect(choice(d, 'y').also).toEqual({ containers: true });
    await choice(d, 'y').run();
    expect(containersApi.removeContainer).toHaveBeenCalledWith('c-web', { volumes: false, force: false });
    expect(volumesApi.removeVolume).not.toHaveBeenCalled();
    expect(networksApi.removeNetwork).not.toHaveBeenCalled();
    expect(imagesApi.removeImageRefs).not.toHaveBeenCalled();
  });

  it('v is rm -v and nothing more; named data goes only on the line that names it', async () => {
    const d = dialog(removalDialog(removalOf([web]), world));
    expect(choice(d, 'v').also).toEqual({ containers: true, volumes: true });
    await choice(d, 'v').run();
    expect(containersApi.removeContainer).toHaveBeenCalledWith('c-web', { volumes: true, force: false });
    expect(volumesApi.removeVolume).not.toHaveBeenCalled();

    await choice(d, 'a').run();
    expect(volumesApi.removeVolume).toHaveBeenCalledWith('data');
    expect(volumesApi.removeVolume).not.toHaveBeenCalledWith(ANON);
    expect(networksApi.removeNetwork).toHaveBeenCalledWith('mine-id');
    expect(imagesApi.removeImageRefs).toHaveBeenCalledWith(['sha256:web']);
    expect(choice(d, 'a').also).toEqual({
      containers: true,
      volumes: true,
      networks: true,
      images: true,
    });
  });

  it('i takes its image and nothing else', async () => {
    const d = dialog(removalDialog(removalOf([web]), world));
    expect(choice(d, 'i').also).toEqual({ containers: true, images: true });
    await choice(d, 'i').run();
    expect(imagesApi.removeImageRefs).toHaveBeenCalledWith(['sha256:web']);
    expect(volumesApi.removeVolume).not.toHaveBeenCalled();
  });

  it('greys out what it would not take', () => {
    const bare = stopped({ id: 'c-bare', name: 'bare', imageId: 'sha256:none' });
    const d = dialog(removalDialog(removalOf([bare]), world));
    expect(choice(d, 'v').disabled).toMatch(/no anonymous volumes/);
    expect(choice(d, 'i').disabled).toBeTruthy();
    expect(choice(d, 'a').disabled).toBeTruthy();
    expect(choice(d, 'y').disabled).toBeUndefined();
  });

  it('a running one stops gracefully first, and the dialog says so', async () => {
    const d = dialog(removalDialog(removalOf([live]), world));
    expect(d.message).toContain('It is running: it stops first.');
    expect(choice(d, 'y').detail).toContain('stop and remove');
    await choice(d, 'y').run();
    expect(containersApi.stopContainer).toHaveBeenCalledWith('c-live');
    expect(containersApi.removeContainer).toHaveBeenCalledWith('c-live', { volumes: false, force: true });
  });

  it('a stopped one is not stopped', async () => {
    await choice(dialog(removalDialog(removalOf([web]), world)), 'y').run();
    expect(containersApi.stopContainer).not.toHaveBeenCalled();
  });

  it('a stopped row is sent force: false, and a running one still gets stop, then force', async () => {
    await choice(dialog(removalDialog(removalOf([web, live]), world)), 'y').run();
    expect(containersApi.stopContainer).toHaveBeenCalledTimes(1);
    expect(containersApi.stopContainer).toHaveBeenCalledWith('c-live');
    expect(containersApi.removeContainer).toHaveBeenCalledWith('c-web', { volumes: false, force: false });
    expect(containersApi.removeContainer).toHaveBeenCalledWith('c-live', { volumes: false, force: true });
  });

  it('a stopped row started since is refused: what it uses stays, and the reason comes back', async () => {
    vi.mocked(containersApi.removeContainer).mockRejectedValue(new Error('container is running'));
    const d = dialog(removalDialog(removalOf([web]), world));
    await expect(choice(d, 'a').run()).rejects.toThrow("Couldn't remove web — container is running");
    expect(networksApi.removeNetwork).not.toHaveBeenCalled();
    expect(imagesApi.removeImageRefs).not.toHaveBeenCalled();
  });

  it('notes who depends on it, without blocking', () => {
    const needed = stopped({
      id: 'c-n',
      name: 'needed',
      links: [{ relation: 'needed-by', container: user(live), target: 'live' }],
    });
    expect(dialog(removalDialog(removalOf([needed]), world)).message).toContain('live depends on it.');
  });

  it('blocks when another runs in its network, or it is already going', () => {
    const lender = stopped({
      id: 'c-l',
      name: 'lender',
      links: [{ relation: 'shares-network', container: user(live), target: 'live' }],
    });
    expect(removalDialog(removalOf([lender]), world)).toEqual({
      blocked: 'Cannot delete lender: live runs in its network',
    });
    const going = stopped({ id: 'c-g', name: 'going', status: 'removing' });
    expect(removalDialog(removalOf([going]), world)).toEqual({
      blocked: 'Cannot delete going: already being removed',
    });
  });
});

describe('removalDialog on marked containers', () => {
  const b = stopped({ id: 'c-b', name: 'b' });

  it('counts, says how many stop first and how many the filter hides', () => {
    const d = dialog(removalDialog(removalOf([web, live, b]), world, (key) => key === 'c:c-b'));
    expect(d.title).toBe('Remove 3 containers?');
    expect(d.message).toContain('web, live and b will be permanently removed.');
    expect(d.message).toContain('1 running will be stopped first.');
    expect(d.message).toContain('1 of them is hidden by the filter.');
  });

  it('notes what is blocked and goes on with the rest', () => {
    const lender = stopped({
      id: 'c-l',
      name: 'lender',
      links: [{ relation: 'shares-network', container: user(live), target: 'live' }],
    });
    const d = dialog(removalDialog(removalOf([web, lender]), world));
    expect(d.title).toBe('Remove container?');
    expect(d.message).toContain("1 more marked can't be deleted and stays marked: live runs in its network.");
  });

  it('all blocked: the first reason, and that it holds for all', () => {
    const a = stopped({ id: 'g1', name: 'g1', status: 'removing' });
    const c = stopped({ id: 'g2', name: 'g2', status: 'removing' });
    expect(removalDialog(removalOf([a, c]), world)).toEqual({
      blocked: 'Cannot delete g1: already being removed (all 2 marked)',
    });
  });
});

describe('stackDialog', () => {
  const labels = { 'com.docker.compose.project': 'shop' };
  const compose = (service: string, dependsOn: string[] = []) => ({
    project: 'shop',
    service,
    configFiles: [],
    dependsOn,
    oneoff: false,
  });
  const db = makeContainer({
    id: 'c-db',
    name: 'shop-db-1',
    labels,
    compose: compose('db'),
    imageId: 'sha256:db',
    imageName: 'db:1',
  });
  const api = makeContainer({ id: 'c-api', name: 'shop-api-1', labels, compose: compose('api', ['db']) });
  const [stack] = groupIntoStacks([db, api]) as [Stack];
  const stackWorld: DeleteWorld = {
    containers: [db, api],
    images: [makeImage('sha256:db', ['db:1'], { users: [user(db)], inUse: true })],
    volumes: [
      makeVolume('shop_data', { stack: 'shop', users: [volumeUser(db)] }),
      makeVolume(ANON, { anonymous: true, users: [volumeUser(db)] }),
    ],
    networks: [makeNetwork('shop_default', { users: [networkUser(db)] })],
  };

  it('offers Down, Down -v, images and everything, y keeping the data', () => {
    const d = dialog(stackDialog(stack, stackWorld));
    expect(d.title).toBe('Take stack shop down?');
    expect(keys(d)).toEqual(['y', 'v', 'i', 'a']);
    expect(choice(d, 'y').label).toBe('Down');
    expect(choice(d, 'y').detail).toBe('stop and remove 2 containers, 1 network · keep volumes, images');
    expect(choice(d, 'v').detail).toBe('also delete 2 volumes');
    expect(choice(d, 'i').detail).toBe('also delete image db:1');
    expect(choice(d, 'a').detail).toBe('also delete 1 named volume, 1 anonymous volume, 1 image');
  });

  it('y passes downStack no volume or image', async () => {
    const d = dialog(stackDialog(stack, stackWorld));
    await choice(d, 'y').run();
    expect(stacksApi.downStack).toHaveBeenCalledWith(
      'shop',
      expect.objectContaining({ anonymousVolumes: false, volumes: [], images: [] }),
    );
    expect(choice(d, 'y').also).toEqual({ containers: true, networks: true });
  });

  it('a passes it all of them', async () => {
    const d = dialog(stackDialog(stack, stackWorld));
    await choice(d, 'a').run();
    expect(stacksApi.downStack).toHaveBeenCalledWith(
      'shop',
      expect.objectContaining({
        anonymousVolumes: true,
        volumes: ['shop_data'],
        images: [{ name: 'db:1', refs: ['sha256:db'], whole: true }],
      }),
    );
  });

  it('(no stack) is not a project', () => {
    const [none] = groupIntoStacks([stopped({ id: 'x', name: 'x' })]) as [Stack];
    expect(none.id).toBe(NO_STACK);
    expect(stackDialog(none, world)).toEqual({ blocked: `Cannot delete ${NO_STACK}: not a compose project` });
  });

  it('counts a tag as a tag: the image stays when it has others', () => {
    const tagged: DeleteWorld = {
      ...stackWorld,
      images: [makeImage('sha256:db', ['db:1', 'db:keep'], { users: [user(db)], inUse: true })],
    };
    const d = dialog(stackDialog(stack, tagged));
    expect(choice(d, 'i').detail).toBe('also delete tag db:1');
    expect(choice(d, 'a').detail).toBe('also delete 1 named volume, 1 anonymous volume, 1 image tag');
  });

  it('a mix of a stack and a lone container says both, and takes each once', async () => {
    const d = dialog(
      removalDialog({ stacks: [stack], containers: [web] }, { ...stackWorld, containers: [db, api, web] }),
    );
    expect(d.title).toBe('Remove 1 stack and 1 container?');
    await choice(d, 'y').run();
    expect(
      vi
        .mocked(containersApi.removeContainer)
        .mock.calls.map((c) => c[0])
        .sort(),
    ).toEqual(['c-api', 'c-db', 'c-web']);
  });
});

describe('stopRemovalChoices', () => {
  it('offers d and v', () => {
    expect(stopRemovalChoices(removalOf([web]), world).map((c) => c.key)).toEqual(['d', 'v']);
  });

  it('greys them out with the reason when it cannot go', () => {
    const lender = makeContainer({
      id: 'c-l',
      name: 'lender',
      links: [{ relation: 'shares-network', container: user(live), target: 'live' }],
    });
    const choices = stopRemovalChoices(removalOf([lender]), world);
    expect(choices.map((c) => c.disabled)).toEqual(['live runs in its network', 'live runs in its network']);
  });
});

const VOLUMES: DeleteKind<VolumeInfo> = {
  noun: 'volume',
  nameOf: (v) => v.name,
  remove: (v) => volumesApi.removeVolume(v.name),
  usersOf: (v) => v.users,
};

describe('rowDialog', () => {
  it('unused: y deletes it, and touches no container', async () => {
    const d = dialog(rowDialog(VOLUMES, makeVolume('idle'), world));
    expect(d.title).toBe('Remove volume?');
    expect(d.message).toBe('idle will be permanently deleted.');
    expect(keys(d)).toEqual(['y']);
    await choice(d, 'y').run();
    expect(volumesApi.removeVolume).toHaveBeenCalledWith('idle');
    expect(containersApi.removeContainer).not.toHaveBeenCalled();
  });

  it('used only by stopped containers: y takes them along, then the row', async () => {
    const order: string[] = [];
    vi.mocked(containersApi.removeContainer).mockImplementation(async (id) => {
      order.push(id);
    });
    vi.mocked(volumesApi.removeVolume).mockImplementation(async (name) => {
      order.push(name);
    });
    const d = dialog(rowDialog(VOLUMES, named, world));
    expect(d.message).toContain('So will its 1 stopped container: web.');
    expect(choice(d, 'y').label).toBe('Remove with 1 stopped container');
    expect(choice(d, 'y').also).toEqual({ containers: true });
    await choice(d, 'y').run();
    expect(order).toEqual(['c-web', 'data']);
    expect(containersApi.removeContainer).toHaveBeenCalledWith('c-web', { volumes: false, force: false });
  });

  it('if the container will not go, the row it uses stays', async () => {
    vi.mocked(containersApi.removeContainer).mockRejectedValue(new Error('stuck'));
    const d = dialog(rowDialog(VOLUMES, named, world));
    await expect(choice(d, 'y').run()).rejects.toThrow("Couldn't remove web — stuck");
    expect(volumesApi.removeVolume).not.toHaveBeenCalled();
  });

  it('a running user blocks, naming it', () => {
    const used = makeVolume('used', { users: [volumeUser(live)], inUse: true });
    expect(rowDialog(VOLUMES, used, world)).toEqual({
      blocked: 'Cannot delete used: in use by running live',
    });
  });

  it('a never reason comes first, whoever uses it', () => {
    const kind = { ...VOLUMES, never: () => 'built-in network' };
    expect(rowDialog(kind, makeVolume('bridge'), world)).toEqual({
      blocked: 'Cannot delete bridge: built-in network',
    });
  });
});

describe('markedDialog', () => {
  const idle = makeVolume('idle');
  const idle2 = makeVolume('idle2');
  const used = makeVolume('used', { users: [volumeUser(live)], inUse: true });

  it('all free: y deletes them, naming what goes and what stays', async () => {
    const d = dialog(markedDialog(VOLUMES, [idle, idle2, used], world, (v) => v === idle2));
    expect(d.title).toBe('Remove 2 volumes?');
    expect(d.message).toBe(
      "idle and idle2 will be permanently deleted. 1 of them is hidden by the filter. 1 more marked can't be deleted and stays marked: in use by running live.",
    );
    expect(keys(d)).toEqual(['y']);
    await choice(d, 'y').run();
    expect(vi.mocked(volumesApi.removeVolume).mock.calls.map((c) => c[0])).toEqual(['idle', 'idle2']);
  });

  it('some used by stopped: y keeps to the free ones, c takes those containers too', async () => {
    const d = dialog(markedDialog(VOLUMES, [idle, named], world));
    expect(keys(d)).toEqual(['y', 'c']);
    await choice(d, 'y').run();
    expect(containersApi.removeContainer).not.toHaveBeenCalled();
    expect(vi.mocked(volumesApi.removeVolume).mock.calls.map((c) => c[0])).toEqual(['idle']);

    vi.mocked(volumesApi.removeVolume).mockClear();
    await choice(d, 'c').run();
    expect(containersApi.removeContainer).toHaveBeenCalledWith('c-web', { volumes: false, force: false });
    expect(vi.mocked(volumesApi.removeVolume).mock.calls.map((c) => c[0])).toEqual(['idle', 'data']);
  });

  it('dedupes a container two marked rows share', async () => {
    const also = makeVolume('also', { users: [volumeUser(web)], inUse: true });
    const d = dialog(markedDialog(VOLUMES, [named, also], world));
    expect(choice(d, 'y').disabled).toBeTruthy();
    expect(choice(d, 'c').detail).toContain('1 stopped container');
    await choice(d, 'c').run();
    expect(containersApi.removeContainer).toHaveBeenCalledTimes(1);
  });

  it('all blocked: first reason, for all', () => {
    const used2 = makeVolume('used2', { users: [volumeUser(live)], inUse: true });
    expect(markedDialog(VOLUMES, [used, used2], world)).toEqual({
      blocked: 'Cannot delete used: in use by running live (all 2 marked)',
    });
  });
});

const IMAGES: DeleteKind<ImageInfo> = {
  noun: 'image',
  nameOf: (i) => i.tags[0] ?? i.id,
  remove: (i) => imagesApi.removeImage(i.id, i.tags),
  usersOf: (i) => i.users,
  offersAnonymous: true,
};

describe('imageDialog', () => {
  const free = (tags: string[]) => makeImage('sha256:x', tags);

  it('unused with one tag or none is like any row', () => {
    expect(keys(dialog(imageDialog(free(['a:1']), world, IMAGES)))).toEqual(['y']);
    expect(keys(dialog(imageDialog(free([]), world, IMAGES)))).toEqual(['y']);
  });

  it('unused with several tags: y and digits untag, a removes the image', async () => {
    const d = dialog(imageDialog(free(['a:1', 'a:2', 'a:3']), world, IMAGES));
    expect(keys(d)).toEqual(['y', '2', '3', 'a']);
    await choice(d, '2').run();
    expect(imagesApi.removeImageRefs).toHaveBeenCalledWith(['a:2']);
    await choice(d, 'a').run();
    expect(imagesApi.removeImage).toHaveBeenCalledWith('sha256:x', ['a:1', 'a:2', 'a:3']);
  });

  it('gives keys to nine tags at most, and says so', () => {
    const tags = Array.from({ length: 11 }, (_, i) => `a:${i}`);
    const d = dialog(imageDialog(free(tags), world, IMAGES));
    expect(keys(d)).toEqual(['y', '2', '3', '4', '5', '6', '7', '8', '9', 'a']);
    expect(d.message).toContain('2 more tags only go with the image.');
  });

  it('used only by stopped, one tag: y takes them; v their anonymous volumes too', async () => {
    const d = dialog(imageDialog(webImage, world, IMAGES));
    expect(keys(d)).toEqual(['y', 'v']);
    expect(choice(d, 'y').label).toBe('Remove with 1 stopped container');
    expect(choice(d, 'v').detail).toBe('also delete their 1 anonymous volume');
    await choice(d, 'v').run();
    expect(containersApi.removeContainer).toHaveBeenCalledWith('c-web', { volumes: true, force: false });
    expect(imagesApi.removeImage).toHaveBeenCalledWith('sha256:web', ['web:1']);
  });

  it('used only by stopped, several tags: untag, c or v', () => {
    const img = makeImage('sha256:web', ['web:1', 'web:2'], { users: [user(web)], inUse: true });
    const d = dialog(imageDialog(img, world, IMAGES));
    expect(keys(d)).toEqual(['y', '2', 'c', 'v']);
    expect(choice(d, 'c').detail).toBe('all 2 tags · keep their volumes');
  });

  it('used by a running one: several tags untag only, one tag is blocked', () => {
    const several = makeImage('sha256:live', ['live:1', 'live:2'], { users: [user(live)], inUse: true });
    const d = dialog(imageDialog(several, world, IMAGES));
    expect(keys(d)).toEqual(['y', '2']);
    expect(d.message).toContain('in use by running live. The image stays');

    const one = makeImage('sha256:live', ['live:1'], { users: [user(live)], inUse: true });
    expect(imageDialog(one, world, IMAGES)).toEqual({
      blocked: 'Cannot delete live:1: in use by running live',
    });
  });

  it('never asks for force', async () => {
    const d = dialog(imageDialog(free(['a:1', 'a:2']), world, IMAGES));
    await choice(d, 'y').run();
    expect(imagesApi.removeImageRefs).toHaveBeenCalledWith(['a:1']);
  });
});

describe('containerCleanupDialog', () => {
  const oneOff = stopped({
    id: 'c-run',
    name: 'run',
    compose: { project: 'p', service: 's', configFiles: [], dependsOn: [], oneoff: true },
  });

  it('counts one-offs and all stopped; nothing running, nothing another runs in', () => {
    const lender = stopped({
      id: 'c-l',
      name: 'lender',
      links: [{ relation: 'shares-network', container: user(live), target: 'live' }],
    });
    const d = containerCleanupDialog([web, oneOff, live, lender], false);
    expect(d.title).toBe('Clean up containers?');
    expect(keys(d)).toEqual(['o', 'u']);
    expect(choice(d, 'o').detail).toContain('1 container');
    expect(choice(d, 'u').detail).toContain('2 containers');
  });

  it('keeps volumes', async () => {
    await choice(containerCleanupDialog([web], false), 'u').run();
    // Not forced: one started since the poll is refused, not killed.
    expect(containersApi.removeContainer).toHaveBeenCalledWith('c-web', { force: false });
    expect(containerCleanupDialog([web], false).message).toContain('their volumes kept');
  });

  it('says when the filter narrowed it', () => {
    expect(containerCleanupDialog([web], true).message).toContain('Only among the 1 the filter shows.');
  });
});

describe('stackCleanupDialog', () => {
  const labels = { 'com.docker.compose.project': 'old' };
  const member = stopped({ id: 'c-m', name: 'old-1', labels });
  const liveMember = makeContainer({
    id: 'c-n',
    name: 'new-1',
    labels: { 'com.docker.compose.project': 'new' },
  });
  const stacks = groupIntoStacks([member, liveMember]);
  const stackWorld: DeleteWorld = {
    containers: [member, liveMember],
    images: [],
    volumes: [],
    networks: [makeNetwork('old_default', { users: [networkUser(member)] })],
  };

  it('offers only stopped stacks, and takes them down', async () => {
    const d = stackCleanupDialog(stacks, stackWorld, false);
    expect(keys(d)).toEqual(['u']);
    expect(choice(d, 'u').detail).toContain('1 stack');
    expect(choice(d, 'u').also).toEqual({ containers: true, networks: true });
    await choice(d, 'u').run();
    // Not forced: one started since the poll is refused, not killed.
    expect(containersApi.removeContainer).toHaveBeenCalledWith('c-m', { volumes: false, force: false });
    expect(networksApi.removeNetwork).toHaveBeenCalledTimes(1);
    expect(volumesApi.removeVolume).not.toHaveBeenCalled();
    expect(imagesApi.removeImageRefs).not.toHaveBeenCalled();
  });

  it('one started since is refused: its network stays, and the cause fits the footer', async () => {
    vi.mocked(containersApi.removeContainer).mockRejectedValue(
      new Error(
        'Failed to remove container 70d8: (HTTP code 409) unexpected - cannot remove container "/old-1": container is running: stop the container before removing or force remove',
      ),
    );
    await expect(choice(stackCleanupDialog(stacks, stackWorld, false), 'u').run()).rejects.toThrow(
      /^Removed 0 of 1 stack; couldn't remove old — Couldn't remove old-1 — container is running$/,
    );
    expect(networksApi.removeNetwork).not.toHaveBeenCalled();
  });
});

describe('reclaimDialog', () => {
  const noHooks = { started: () => {}, settled: () => {}, freed: () => 2048 };
  const mib = 1024 * 1024;

  const stoppedUser = stopped({ id: 'c-old', name: 'old', imageId: 'sha256:used' });
  const runningUser = makeContainer({ id: 'c-run', name: 'run', imageId: 'sha256:held' });
  const spec: DeleteWorld = {
    containers: [stoppedUser, runningUser],
    images: [
      makeImage('sha256:free', ['free:1']),
      makeImage('sha256:used', ['used:1'], { users: [user(stoppedUser)], inUse: true }),
      makeImage('sha256:held', ['held:1'], { users: [user(runningUser)], inUse: true }),
    ],
    volumes: [makeVolume('named'), makeVolume(ANON, { anonymous: true })],
    networks: [],
  };
  const usage = {
    layersBytes: 300 * mib,
    images: ['free', 'used', 'held'].map((n) => ({
      id: `sha256:${n}`,
      parentId: '',
      sizeBytes: 100 * mib,
      sharedBytes: 0,
      containers: n === 'free' ? 0 : 1,
    })),
    containers: [
      { id: 'c-old', name: 'old', imageId: 'sha256:used', rwBytes: mib, volumes: [], networks: [] },
      { id: 'c-run', name: 'run', imageId: 'sha256:held', rwBytes: 0, volumes: [], networks: [] },
    ],
    volumes: [
      { name: 'named', sizeBytes: 5 * mib, refCount: 0 },
      { name: ANON, sizeBytes: 6 * mib, refCount: 0 },
    ],
    cache: [],
  };
  const pulled = { layers: [], sizes: [], recover: 'pull' as const };
  const layers = new Map(usage.images.map((i) => [i.id, pulled]));
  const report = classifyCleanup(spec, diskModel(usage, layers));

  const offer = (keys: string[]): DeleteOutcome => reclaimDialog(keys, report, spec, noHooks);
  const asDialog = (o: DeleteOutcome): ActionDialog => {
    if (isBlocked(o)) throw new Error(o.blocked);
    return o;
  };
  const pick = (o: DeleteOutcome, key: string) => asDialog(o).choices.find((c) => c.key === key);

  it('says what stops it when nothing marked can go', () => {
    expect(offer(['i:sha256:held'])).toEqual({
      blocked: 'Cannot delete held:1: in use by running run',
    });
  });

  it('y needs no other container and no named volume, and says what it frees', () => {
    const o = offer(['i:sha256:free', `v:${ANON}`]);
    expect(pick(o, 'y')?.detail).toBe('2 objects · frees 106 MiB');
    expect(pick(o, 'c')).toBeUndefined();
    expect(pick(o, 'a')).toBeUndefined();
  });

  it('c appears only when a row needs its stopped containers, and counts them', () => {
    const o = offer(['i:sha256:free', 'i:sha256:used']);
    expect(pick(o, 'y')?.detail).toBe('1 object · frees 100 MiB');
    expect(pick(o, 'c')?.detail).toBe('3 objects · with 1 stopped container · frees 201 MiB');
  });

  it('a appears only for a named volume, and says how much of what', () => {
    const o = offer(['i:sha256:free', 'v:named']);
    expect(pick(o, 'y')?.detail).toBe('1 object · frees 100 MiB');
    expect(pick(o, 'c')).toBeUndefined();
    expect(pick(o, 'a')?.detail).toBe('2 objects · frees 105 MiB · 1 named volume (5 MiB): named');
  });

  it('greys y when only a further pick takes anything', () => {
    expect(pick(offer(['v:named']), 'y')?.disabled).toContain('named volume');
    expect(pick(offer(['v:named']), 'a')?.disabled).toBeUndefined();
  });

  it('names what is blocked, and what the filter hides', () => {
    const o = reclaimDialog(['i:sha256:free', 'i:sha256:held'], report, spec, noHooks, (k) =>
      k.includes('free'),
    );
    const { message } = asDialog(o);
    expect(message).toContain('1 of them is hidden by the filter');
    expect(message).toContain("1 more marked can't be deleted and stays marked");
  });

  it('says which images have to be rebuilt, and what stays until the cache goes', () => {
    const builtModel = diskModel(
      { ...usage, cache: [{ id: 'r', sizeBytes: 40 * mib, shared: true, inUse: false }] },
      new Map(usage.images.map((i) => [i.id, { ...pulled, recover: 'rebuild' as const }])),
    );
    const o = reclaimDialog(['i:sha256:free'], classifyCleanup(spec, builtModel), spec, noHooks);
    expect(asDialog(o).message).toContain('free:1 must be rebuilt');
    expect(asDialog(o).message).toContain('Up to 40 MiB more goes only once the build cache does');
  });

  it('removes on the pick and reports the figures read afterwards', async () => {
    const settled = vi.fn();
    const started = vi.fn();
    let freed = 0;
    const o = reclaimDialog(['i:sha256:free'], report, spec, {
      started,
      settled,
      freed: () => freed,
    });
    const y = pick(o, 'y')!;
    await y.run();
    freed = 3 * mib;
    expect(started).toHaveBeenCalled();
    expect(imagesApi.removeImageRefs).toHaveBeenCalledWith(['sha256:free']);
    expect(settled).toHaveBeenCalledWith({ removed: ['i:sha256:free'], failed: [], skipped: [] });
    expect((y.done as () => string)()).toBe('Removed 1 object · freed ~3 MiB');
  });

  it('throws when something failed, and tells the failure with its figure', async () => {
    vi.mocked(imagesApi.removeImageRefs).mockRejectedValue(new Error('conflict'));
    const y = pick(offer(['i:sha256:free']), 'y')!;
    await expect(y.run()).rejects.toThrow("couldn't remove free:1 — conflict");
    expect(y.failed?.()).toBe("Removed 0 of 1 · freed ~2 KiB · couldn't remove free:1 — conflict");
  });
});

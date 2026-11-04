import type {
  AlsoChanges,
  ContainerInfo,
  ContainerUser,
  DeleteWorld,
  ImageInfo,
  NetworkInfo,
  VolumeInfo,
} from '@models/docker';
import { hiddenOnNetworks } from '@utils/disk-usage';
import { nameList } from '@utils/format';
import { normalizeImageName } from '@utils/outdated';
import { startWaves, stackResources, type Stack } from '@utils/stacks';
import { isActive } from '@utils/status';

/** A thing to remove: its ID to act, its name to report a failure by. */
export interface Named {
  id: string;
  name: string;
}

/** An image, or some of its tags, on the way out: deleted by these references, in order. */
export interface ImageRemoval {
  name: string;
  refs: string[];
  /** The image itself goes. Otherwise only the tags in `refs` do. */
  whole: boolean;
}

/** Everything one deletion removes, in what `removeAll` does first to last. */
export interface RemovalTargets {
  /** The running ones, in the order to stop them (dependents first). */
  stop: Named[][];
  containers: Named[];
  /** `rm -v`: their anonymous volumes go with them. */
  anonymousVolumes: boolean;
  networks: Named[];
  /** Named volumes. Anonymous ones go through `anonymousVolumes`, and would be gone by now. */
  volumes: string[];
  images: ImageRemoval[];
}

/**
 * Who a deletion starts from. A stack goes whole, as `compose down` would; `containers` are those
 * outside the stacks listed, each going on its own.
 */
export interface Removal {
  stacks: Stack[];
  containers: ContainerInfo[];
}

export const removalOf = (containers: ContainerInfo[]): Removal => ({ stacks: [], containers });

/** Every container a removal takes, once each. */
export function removalContainers({ stacks, containers }: Removal): ContainerInfo[] {
  const byId = new Map<string, ContainerInfo>();
  for (const c of [...stacks.flatMap((s) => s.services), ...containers]) byId.set(c.id, c);
  return [...byId.values()];
}

/** How a resource is used, the way the daemon would count it: stopped containers count. */
export type Usage = 'free' | 'stopped' | 'running';

/** A user that can't be taken along: running, or on its way out already. */
const isHeld = (u: Pick<ContainerUser, 'status'>): boolean => isActive(u.status) || u.status === 'removing';

export function usageOf(users: Array<Pick<ContainerUser, 'status'>>): Usage {
  if (users.length === 0) return 'free';
  return users.some(isHeld) ? 'running' : 'stopped';
}

function uniqueUsers<T extends { id: string }>(users: T[]): T[] {
  return [...new Map(users.map((u) => [u.id, u])).values()];
}

/**
 * Why nothing can delete what these use, or null. Only a user that can't be taken along stops it.
 */
export function inUseReason(users: ContainerUser[]): string | null {
  const held = uniqueUsers(users).filter(isHeld);
  return held.length > 0 ? `in use by running ${nameList(held.map((u) => u.name))}` : null;
}

/** A container that would break if another went: it runs in that one's network. */
export interface BrokenStayer {
  /** The one going. */
  container: ContainerInfo;
  stayer: string;
}

/**
 * The containers staying that run inside the network stack of one going (`--network container:`).
 * The daemon lets it go, and the stayer then fails on its next restart, so the client has to refuse.
 */
export function breaksStayers(going: ContainerInfo[]): BrokenStayer[] {
  const ids = new Set(going.map((c) => c.id));
  return going.flatMap((container) =>
    (container.links ?? []).flatMap((l) =>
      l.relation === 'shares-network' && l.container && !ids.has(l.container.id)
        ? [{ container, stayer: l.container.name }]
        : [],
    ),
  );
}

const breakReason = (broken: BrokenStayer[]): string =>
  `${nameList([...new Set(broken.map((b) => b.stayer))])} ${broken.length === 1 ? 'runs' : 'run'} in its network`;

/**
 * Why a resource can't go even taking its stopped users along, or null: one of them is running, or
 * taking them would break a container that stays.
 */
export function blockedReason(users: ContainerUser[], world: DeleteWorld): string | null {
  const held = inUseReason(users);
  if (held) return held;
  const ids = new Set(users.map((u) => u.id));
  const broken = breaksStayers(world.containers.filter((c) => ids.has(c.id)));
  return broken.length > 0 ? breakReason(broken) : null;
}

/** What a removal can't take, by name, and why. */
export interface RemovalBlock {
  name: string;
  reason: string;
}

/**
 * Takes out of a removal what can't go, until what is left breaks nothing: what stays because it
 * was blocked can in turn be broken by another going. Containers already being removed are left out
 * of a stack quietly (they are going anyway), and block a lone one.
 */
export function settleRemoval(removal: Removal): { removal: Removal; blocked: RemovalBlock[] } {
  const blocked: RemovalBlock[] = [];
  let stacks = removal.stacks;
  let containers = removal.containers.filter((c) => {
    if (c.status !== 'removing') return true;
    blocked.push({ name: c.name, reason: 'already being removed' });
    return false;
  });
  for (;;) {
    const broken = breaksStayers(removalContainers({ stacks, containers }));
    if (broken.length === 0) return { removal: { stacks, containers }, blocked };
    const goners = new Set(broken.map((b) => b.container.id));
    const reasonFor = (c: ContainerInfo): string =>
      breakReason(broken.filter((b) => b.container.id === c.id));
    for (const s of stacks) {
      const member = s.services.find((c) => goners.has(c.id));
      if (member) blocked.push({ name: s.id, reason: reasonFor(member) });
    }
    for (const c of containers) if (goners.has(c.id)) blocked.push({ name: c.name, reason: reasonFor(c) });
    stacks = stacks.filter((s) => !s.services.some((c) => goners.has(c.id)));
    containers = containers.filter((c) => !goners.has(c.id));
  }
}

/** What goes along with a removal, because nothing else uses it. See `leftovers`. */
export interface Leftovers {
  /** Networks of the stacks going that nothing else uses: they go with the stack, whatever the pick. */
  stackNetworks: NetworkInfo[];
  /** Named volumes the stacks' projects made and nothing else uses: `down -v`. */
  stackVolumes: VolumeInfo[];
  /** Anonymous volumes nothing else mounts: `rm -v` / `down -v`. */
  anonymous: VolumeInfo[];
  /** Named volumes only the lone containers going use: only on the pick that names them. */
  volumes: VolumeInfo[];
  /** User networks only the lone containers going are on: only on the pick that names them. */
  networks: NetworkInfo[];
  images: ImageRemoval[];
  /** The stacks' own networks and volumes something else still uses: kept whatever the pick. */
  shared: number;
}

/** The references deleting a whole image takes: every tag but one by name, then the ID, never forced. */
export function imageRemovalSteps(id: string, tags: string[]): string[] {
  return [...tags.slice(0, -1), id];
}

/**
 * What a container's image loses when every user is going. One tag or none: the image. With several,
 * only the tags they were created from (as `compose down --rmi` does), and the image once none is
 * left. A tag that has moved on to another image isn't among this one's, so it is never touched.
 */
function imageLeftover(img: ImageInfo, users: ContainerInfo[]): ImageRemoval | null {
  const name = img.tags[0] ?? img.id;
  const whole = (): ImageRemoval => ({ name, refs: imageRemovalSteps(img.id, img.tags), whole: true });
  if (img.tags.length <= 1) return whole();
  const from = new Set(users.map((c) => normalizeImageName(c.imageName)));
  const created = img.tags.filter((t) => from.has(normalizeImageName(t)));
  if (created.length === 0) return null;
  if (created.length === img.tags.length) return whole();
  return { name: created[0], refs: created, whole: false };
}

/**
 * What only the containers going use. A resource goes along only if every user, stopped ones
 * included, is going: anything else could be broken by it. Built-in networks never go, nor does a
 * network a container hidden from the listing is on.
 *
 * A stack's own networks and named volumes go whether or not a container still uses them (a project
 * can leave a volume unused); what it mounts but didn't create, it doesn't own, so `compose down`
 * would leave it, and so does this. A lone container owns whatever only it uses.
 */
export function leftovers(removal: Removal, world: DeleteWorld): Leftovers {
  const going = removalContainers(removal);
  const ids = new Set(going.map((c) => c.id));
  const onlyGoing = (users: Array<{ id: string }>): boolean => users.every((u) => ids.has(u.id));

  const hiddenOn = hiddenOnNetworks(world.disk?.usage, world.containers);
  const free = (n: NetworkInfo): boolean => !n.builtin && !hiddenOn.has(n.name);

  const own = removal.stacks.map((s) => stackResources(s, world));
  const ownNetworks = own.flatMap((o) => o.networks).filter((n) => !n.builtin);
  // An anonymous volume is `rm -v`'s if something mounts it; one nothing mounts only an explicit
  // delete can reach.
  const ownVolumes = own.flatMap((o) => o.volumes).filter((v) => !v.anonymous || v.users.length === 0);
  const stackNetworks = ownNetworks.filter((n) => free(n) && onlyGoing(n.users));
  const stackVolumes = ownVolumes.filter((v) => onlyGoing(v.users));
  const shared = ownNetworks.length - stackNetworks.length + (ownVolumes.length - stackVolumes.length);

  const taken = new Set([...stackNetworks.map((n) => n.name), ...stackVolumes.map((v) => v.name)]);
  const loose = new Set(removal.containers.map((c) => c.id));
  const looseOnly = (users: Array<{ id: string }>): boolean =>
    onlyGoing(users) && users.some((u) => loose.has(u.id));

  const anonymous = world.volumes.filter(
    (v) => v.anonymous && v.users.length > 0 && onlyGoing(v.users) && !taken.has(v.name),
  );
  const volumes = world.volumes.filter((v) => !v.anonymous && looseOnly(v.users) && !taken.has(v.name));
  const networks = world.networks.filter((n) => free(n) && looseOnly(n.users) && !taken.has(n.name));

  const imageIds = new Set(going.map((c) => c.imageId));
  const images = world.images.flatMap((img) => {
    if (!imageIds.has(img.id) || img.users.length === 0 || !onlyGoing(img.users)) return [];
    const left = imageLeftover(
      img,
      going.filter((c) => c.imageId === img.id),
    );
    return left ? [left] : [];
  });

  return { stackNetworks, stackVolumes, anonymous, volumes, networks, images, shared };
}

/** What a pick takes on top of the containers and their stacks' networks. */
export interface RemovalPick {
  /** Anonymous volumes, and the stacks' named ones. */
  volumes?: boolean;
  images?: boolean;
  /** Named volumes and user networks only the lone containers use. */
  named?: boolean;
}

const namedOf = ({ id, name }: Named): Named => ({ id, name });

/** Dependents first, the way compose stops a project. */
function stopOrder(containers: ContainerInfo[]): Named[][] {
  return startWaves(containers.filter((c) => isActive(c.status)))
    .map((wave) => wave.map(namedOf))
    .reverse();
}

/** What a pick removes. `left` is `leftovers` for this removal. */
export function removalTargets(removal: Removal, left: Leftovers, pick: RemovalPick = {}): RemovalTargets {
  const going = removalContainers(removal).filter((c) => c.status !== 'removing');
  return {
    stop: stopOrder(going),
    containers: going.map(namedOf),
    anonymousVolumes: pick.volumes === true,
    networks: [...left.stackNetworks, ...(pick.named ? left.networks : [])].map(namedOf),
    volumes: [...(pick.volumes ? left.stackVolumes : []), ...(pick.named ? left.volumes : [])].map(
      (v) => v.name,
    ),
    images: pick.images ? left.images : [],
  };
}

/** The listings these targets change. A pick's `also` always comes from here, never by hand. */
export function alsoFor(targets: Partial<RemovalTargets>): AlsoChanges {
  const also: AlsoChanges = {};
  if (targets.containers?.length) also.containers = true;
  if (targets.images?.length) also.images = true;
  if (targets.anonymousVolumes || targets.volumes?.length) also.volumes = true;
  if (targets.networks?.length) also.networks = true;
  return also;
}

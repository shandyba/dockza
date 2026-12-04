import type {
  ContainerInfo,
  ContainerUser,
  DeleteWorld,
  DiskContainer,
  DiskModel,
  ImageInfo,
  NetworkInfo,
  VolumeInfo,
} from '@models/docker';
import type { ResourceRef } from '@models/nav';
import {
  blockedReason,
  breaksStayers,
  imageRemovalSteps,
  removalOf,
  settleRemoval,
  type RemovalBlock,
} from '@utils/deletion';
import {
  hiddenContainers,
  hiddenNote,
  hiddenOnNetworks,
  NOTHING_GOING,
  reclaim,
  uncountedNote,
  usedBytes,
  type Going,
  type Reclaim,
} from '@utils/disk-usage';
import type { FilterFields } from '@utils/filter';
import { humanBytes, nameList, plural, shortId } from '@utils/format';
import { containerRef, imageLabel, imageRef, networkRef, volumeRef } from '@utils/nav-history';
import { isActive } from '@utils/status';

export type CleanupGroup = 'free' | 'could' | 'inUse';

export type CleanupObject = 'image' | 'volume' | 'container' | 'network' | 'cache';

/** The groups, in the order they read: what to take first, down to what can't go. */
export const CLEANUP_GROUPS: CleanupGroup[] = ['free', 'could', 'inUse'];

/** The one row a clean-up marks for the build cache: it only goes whole. */
export const CACHE_KEY = 'cache';

/** An object a clean-up can look at. Each lands in exactly one group. */
export interface CleanupRow {
  /** `i:<id>`, `v:<name>`, `c:<id>`, `n:<name>`, `cache`: what a mark holds on to. */
  key: string;
  object: CleanupObject;
  group: CleanupGroup;
  /** The kind it is listed under, in its group. */
  section: string;
  /** What the daemon knows it by. */
  id: string;
  name: string;
  /** What deleting it means. For what's in use, who holds it. */
  note: string;
  /** Why it can't go. Only what is In use has one. */
  reason?: string;
  /** The stopped containers that have to go first: it can't go while they exist. */
  requires: ContainerUser[];
  /** A named volume: its data can't be recovered, so it goes only on the pick that says so. */
  dataAtRisk: boolean;
  /** Its image would have to be built again, not pulled. */
  rebuild: boolean;
  /** What it takes up as a whole, when that differs from what deleting it frees. */
  fullBytes: number | null;
  /** What deleting it alone frees. */
  alone: Reclaim;
  /** What it holds that nothing else does: all In use rows can say. */
  ownBytes: number;
  /** An image's tags, deleted by name before its ID. */
  tags: string[];
  filter: FilterFields;
  /** Where `Enter` leads, if anywhere. */
  ref?: ResourceRef;
  /** Why `Enter` leads nowhere. */
  noDetail?: string;
}

export interface CleanupReport {
  rows: CleanupRow[];
  model: DiskModel;
  /** The bytes on disk, by the same count a run's `freed` is read back with. */
  used: number;
  /** Everything that could go, the cache too. */
  reclaimable: Reclaim;
}

const uniqueUsers = (users: ContainerUser[]): ContainerUser[] => [
  ...new Map(users.map((u) => [u.id, u])).values(),
];

const takes = (users: ContainerUser[]): string => `takes stopped ${nameList(users.map((u) => u.name))}`;

/** What a row needs of `reclaim`: its own object, and the containers that go with it. */
export function goingOf(rows: Array<Pick<CleanupRow, 'object' | 'id' | 'requires'>>): Going {
  const going: Going = { images: [], containers: [], volumes: [], cache: false };
  for (const row of rows) {
    if (row.object === 'image') going.images.push(row.id);
    if (row.object === 'volume') going.volumes.push(row.id);
    if (row.object === 'container') going.containers.push(row.id);
    if (row.object === 'cache') going.cache = true;
    going.containers.push(...row.requires.map((u) => u.id));
  }
  going.containers = [...new Set(going.containers)];
  return going;
}

interface Classifier {
  world: DeleteWorld;
  model: DiskModel;
  hidden: DiskContainer[];
}

type RowBody = Omit<CleanupRow, 'alone'>;

/** Held by what only df knows of: hidden containers, by name, or else `more` it counts but can't name. */
const heldReason = (seen: DiskContainer[], more: number): string | null =>
  seen.length > 0 ? hiddenNote(seen) : more > 0 ? uncountedNote(more) : null;

function imageRow({ world, model, hidden }: Classifier, img: ImageInfo): RowBody {
  const disk = model.images.get(img.id);
  const name = imageLabel(img);
  const fullBytes = disk?.sizeBytes ?? img.sizeMB * 1024 * 1024;
  const base = {
    key: `i:${img.id}`,
    object: 'image' as const,
    id: img.id,
    name,
    fullBytes,
    ownBytes: Math.max(0, fullBytes - (disk?.sharedBytes ?? 0)),
    tags: img.tags,
    requires: [],
    dataAtRisk: false,
    filter: [name, ...img.tags, img.id, 'image'],
    ref: imageRef(img),
  };
  const seen = hidden.filter((c) => c.imageId === img.id);
  const users = uniqueUsers(img.users);
  const reason = heldReason(seen, (disk?.containers ?? 0) - users.length) ?? blockedReason(users, world);
  if (reason) {
    return { ...base, group: 'inUse', section: 'Images', note: reason, reason, rebuild: false };
  }
  const recover = model.layersOf.get(img.id)?.recover;
  const rebuild = recover === 'rebuild';
  const back = recover === undefined ? '' : rebuild ? 'rebuild' : 'pull again';
  if (users.length > 0) {
    return {
      ...base,
      group: 'could',
      section: 'Images',
      note: [takes(users), back].filter(Boolean).join(' · '),
      requires: users,
      rebuild,
    };
  }
  if (img.tags.length === 0) {
    return { ...base, group: 'free', section: 'Images, dangling', note: 'dangling', rebuild: false };
  }
  return { ...base, group: 'could', section: 'Images', note: back, rebuild };
}

function volumeRow({ world, model, hidden }: Classifier, vol: VolumeInfo): RowBody {
  const disk = model.usage.volumes.find((v) => v.name === vol.name);
  const size = disk?.sizeBytes ?? null;
  const base = {
    key: `v:${vol.name}`,
    object: 'volume' as const,
    id: vol.name,
    name: vol.anonymous ? shortId(vol.name) : vol.name,
    fullBytes: size,
    ownBytes: size ?? 0,
    tags: [],
    requires: [],
    rebuild: false,
    filter: [vol.name, vol.stack, 'volume', vol.anonymous ? 'anonymous' : 'named'],
    ref: volumeRef(vol),
  };
  const seen = hidden.filter((c) => c.volumes.includes(vol.name));
  const users = uniqueUsers(vol.users);
  const reason = heldReason(seen, (disk?.refCount ?? 0) - users.length) ?? blockedReason(users, world);
  if (reason) {
    return {
      ...base,
      group: 'inUse',
      section: 'Volumes',
      note: reason,
      reason,
      dataAtRisk: !vol.anonymous,
    };
  }
  const known = [
    ...(vol.stack ? [`of ${vol.stack}`] : []),
    ...(vol.provenance ?? []).map((p) => `made by ${p.image} ${p.path}`),
  ];
  const data = vol.anonymous ? [] : ["data can't be recovered"];
  if (users.length > 0) {
    return {
      ...base,
      group: 'could',
      section: 'Volumes, with data',
      note: [takes(users), ...data, ...known].join(' · '),
      requires: users,
      dataAtRisk: !vol.anonymous,
    };
  }
  if (vol.anonymous) {
    return {
      ...base,
      group: 'free',
      section: 'Volumes, anonymous',
      note: known.join(' · '),
      dataAtRisk: false,
    };
  }
  return {
    ...base,
    group: 'could',
    section: 'Volumes, with data',
    note: [...data, ...(vol.orphaned ? ['orphaned'] : []), ...known].join(' · '),
    dataAtRisk: true,
  };
}

function containerRow({ model }: Classifier, c: ContainerInfo): RowBody {
  const rw = model.usage.containers.find((d) => d.id === c.id)?.rwBytes ?? 0;
  const base = {
    key: `c:${c.id}`,
    object: 'container' as const,
    id: c.id,
    name: c.name,
    fullBytes: rw,
    ownBytes: rw,
    tags: [],
    requires: [],
    dataAtRisk: false,
    rebuild: false,
    filter: [c.name, c.image, c.id, c.compose?.project, 'container'],
    ref: containerRef(c),
  };
  const broken = breaksStayers([c]);
  const held = isActive(c.status) || c.status === 'removing';
  const reason = held
    ? c.status
    : broken.length > 0
      ? `${nameList(broken.map((b) => b.stayer))} ${broken.length === 1 ? 'runs' : 'run'} in its network`
      : null;
  if (reason) return { ...base, group: 'inUse', section: 'Containers', note: reason, reason };
  const back = c.compose && !c.compose.oneoff ? 'compose up recreates it' : 'not recoverable';
  return {
    ...base,
    group: 'could',
    section: 'Containers, stopped',
    note: `${back} · writable data lost`,
  };
}

function hiddenRow(c: DiskContainer): RowBody {
  const note = 'hidden from the listing';
  return {
    key: `c:${c.id}`,
    object: 'container',
    group: 'inUse',
    section: 'Containers',
    id: c.id,
    name: c.name,
    note,
    reason: note,
    fullBytes: c.rwBytes,
    ownBytes: c.rwBytes,
    tags: [],
    requires: [],
    dataAtRisk: false,
    rebuild: false,
    filter: [c.name, c.id, 'container'],
    noDetail: `${c.name} has no detail: it is hidden from the listing`,
  };
}

function networkRow(net: NetworkInfo): RowBody {
  return {
    key: `n:${net.name}`,
    object: 'network',
    group: net.orphaned ? 'free' : 'could',
    section: net.orphaned ? 'Networks, orphaned' : 'Networks, unused',
    id: net.id,
    name: net.name,
    note: net.stack ? `of ${net.stack}` : '',
    fullBytes: 0,
    ownBytes: 0,
    tags: [],
    requires: [],
    dataAtRisk: false,
    rebuild: false,
    filter: [net.name, net.driver, net.id, net.stack, 'network'],
    ref: networkRef(net),
  };
}

function cacheRows(model: DiskModel): RowBody[] {
  const { cache } = model.usage;
  const row = (
    key: string,
    group: CleanupGroup,
    name: string,
    count: number,
    bytes: number,
    note: string,
    reason?: string,
  ): RowBody => ({
    key,
    object: 'cache',
    group,
    section: 'Build cache',
    id: key,
    name: `${name} · ${plural(count, 'record')}`,
    note,
    ...(reason ? { reason } : {}),
    fullBytes: bytes,
    ownBytes: bytes,
    tags: [],
    requires: [],
    dataAtRisk: false,
    rebuild: false,
    filter: ['build cache', 'cache'],
    noDetail: 'The build cache has no detail: it goes whole',
  });
  const sum = (records: typeof cache): number => records.reduce((n, r) => n + r.sizeBytes, 0);
  const busy = cache.filter((r) => r.inUse);
  const held = cache.filter((r) => r.shared && !r.inUse);
  const free = cache.filter((r) => !r.shared && !r.inUse);
  return [
    ...(free.length > 0
      ? [row(CACHE_KEY, 'could', 'Build cache', free.length, sum(free), 'next build is slower')]
      : []),
    ...(held.length > 0
      ? [
          row(
            'cache:held',
            'inUse',
            'Build cache, held by images',
            held.length,
            sum(held),
            'goes once its images go, then shows above',
            'it goes once its images go',
          ),
        ]
      : []),
    ...(busy.length > 0
      ? [
          row(
            'cache:busy',
            'inUse',
            'Build cache, in a build',
            busy.length,
            sum(busy),
            'a build is running',
            'a build is running',
          ),
        ]
      : []),
  ];
}

/**
 * Where every object stands, by first match: anything held, hidden or blocked is In use; what nothing
 * can ask for again is Free; everything else that can go, Could. Built-in networks and networks in use
 * hold no disk, so they aren't listed.
 */
export function classifyCleanup(world: DeleteWorld, model: DiskModel): CleanupReport {
  const hidden = hiddenContainers(model.usage, world.containers);
  const ctx: Classifier = { world, model, hidden };
  const hiddenOn = hiddenOnNetworks(model.usage, world.containers);
  const bodies: RowBody[] = [
    ...world.images.map((img) => imageRow(ctx, img)),
    ...world.volumes.map((v) => volumeRow(ctx, v)),
    ...world.containers.map((c) => containerRow(ctx, c)),
    ...hidden.map(hiddenRow),
    ...world.networks
      .filter((n) => !n.builtin && n.users.length === 0 && !hiddenOn.has(n.name))
      .map(networkRow),
    ...cacheRows(model),
  ];
  const rows = bodies.map(
    (body): CleanupRow => ({
      ...body,
      alone: reclaim(model, body.reason ? NOTHING_GOING : goingOf([body])),
    }),
  );
  return {
    rows,
    model,
    used: usedBytes(model),
    reclaimable: reclaim(model, goingOf(rows.filter((r) => !r.reason))),
  };
}

// --- A pick, as what it removes --------------------------------------------------------------------

/** How far a pick goes: `y` no other container and no named volume, `c` those containers, `a` both. */
export type CleanupPick = 'y' | 'c' | 'a';

const pickTakes = (pick: CleanupPick, row: CleanupRow): boolean => {
  if (pick === 'a') return true;
  if (row.dataAtRisk) return false;
  return pick === 'c' || row.requires.length === 0;
};

/** One thing to remove, and the containers that must be gone first. */
export interface CleanupStep {
  key: string;
  id: string;
  name: string;
  /** IDs. If one of them failed to go, this is skipped: the daemon may not protect its users. */
  requires: string[];
}

export interface CleanupImageStep extends CleanupStep {
  /** Deleted in this order, never forced. */
  refs: string[];
}

export interface CleanupBlock extends RemovalBlock {
  key: string;
}

/** What a pick removes, in what `runCleanup` does first to last. */
export interface CleanupPlan {
  containers: CleanupStep[];
  networks: CleanupStep[];
  volumes: CleanupStep[];
  /** Children first. */
  images: CleanupImageStep[];
  cache: boolean;
  /** The marked rows it will take. */
  rows: CleanupRow[];
  /** What is marked and can't go, by any pick. */
  blocked: CleanupBlock[];
  /** Marked, can go, but on a further pick. */
  left: CleanupRow[];
}

const stepOf = (row: CleanupRow): CleanupStep => ({
  key: row.key,
  id: row.id,
  name: row.name,
  requires: row.requires.map((u) => u.id),
});

/** How far down its parents an image is. On the classic store a parent can't go before its child. */
function imageDepth(id: string, model: DiskModel): number {
  const seen = new Set<string>();
  let depth = 0;
  let at = model.images.get(id)?.parentId;
  while (at && !seen.has(at)) {
    seen.add(at);
    depth++;
    at = model.images.get(at)?.parentId;
  }
  return depth;
}

const neededContainers = (row: CleanupRow): string[] => [
  ...(row.object === 'container' ? [row.id] : []),
  ...row.requires.map((u) => u.id),
];

/**
 * Resolves marks to what a pick removes. A container can be refused because one that stays runs in its
 * network; what needs that container then stays too, and what that frees up is looked at again.
 */
export function planCleanup(
  keys: string[],
  report: CleanupReport,
  world: DeleteWorld,
  pick: CleanupPick,
): CleanupPlan {
  const wanted = new Set(keys);
  const marked = report.rows.filter((r) => wanted.has(r.key));
  const blocked: CleanupBlock[] = marked.flatMap((r) =>
    r.reason ? [{ key: r.key, name: r.name, reason: r.reason }] : [],
  );
  const able = marked.filter((r) => !r.reason);
  let rows = able.filter((r) => pickTakes(pick, r));
  const left = able.filter((r) => !pickTakes(pick, r));
  const byId = new Map(world.containers.map((c) => [c.id, c]));

  let containers: ContainerInfo[];
  for (;;) {
    const ids = new Set(rows.flatMap(neededContainers));
    const settled = settleRemoval(removalOf([...ids].flatMap((id) => byId.get(id) ?? [])));
    containers = settled.removal.containers;
    const staying = new Set(containers.map((c) => c.id));
    const stuck = rows.filter((r) => neededContainers(r).some((id) => !staying.has(id)));
    if (stuck.length === 0) break;
    const reason = settled.blocked[0]?.reason ?? 'one of its containers has to stay';
    blocked.push(...stuck.map((r) => ({ key: r.key, name: r.name, reason })));
    rows = rows.filter((r) => !stuck.includes(r));
  }

  const ofKind = (object: CleanupObject): CleanupRow[] => rows.filter((r) => r.object === object);
  const isMarkedContainer = new Set(ofKind('container').map((r) => r.id));
  return {
    containers: containers.map((c) =>
      isMarkedContainer.has(c.id)
        ? stepOf(ofKind('container').find((r) => r.id === c.id)!)
        : { key: `c:${c.id}`, id: c.id, name: c.name, requires: [] },
    ),
    networks: ofKind('network').map(stepOf),
    volumes: ofKind('volume').map(stepOf),
    images: ofKind('image')
      .sort((a, b) => imageDepth(b.id, report.model) - imageDepth(a.id, report.model))
      .map((r) => ({ ...stepOf(r), refs: imageRemovalSteps(r.id, r.tags) })),
    cache: rows.some((r) => r.object === 'cache'),
    rows,
    blocked,
    left,
  };
}

/** How many objects a plan removes, the containers it takes along included. */
export function planSize(plan: CleanupPlan): number {
  const { containers, networks, volumes, images, cache } = plan;
  return containers.length + networks.length + volumes.length + images.length + (cache ? 1 : 0);
}

// --- What a run did -------------------------------------------------------------------------------

export interface CleanupFailure {
  key: string;
  name: string;
  reason: string;
}

export interface CleanupResult {
  removed: string[];
  failed: CleanupFailure[];
  /** Not tried: a container they needed gone didn't go. `reason` says which. */
  skipped: CleanupFailure[];
}

/** A docker error, down to its cause: a row or the footer has room for little, and already names what it did. */
export function shortReason(message: string): string {
  return message
    .replace(/^Failed to .*?: (?=\(HTTP code)/, '')
    .replace(/^Failed to [\w ]+: /, '')
    .replace(/^\(HTTP code \d+\) [\w ]*- /, '')
    .replace(/^cannot remove container "[^"]*": /, '')
    .replace(/: stop the container before .*$/, '')
    .trim();
}

/** One line for the footer. `freed` is read from fresh figures, and null when they couldn't be. */
export function cleanupSummary(result: CleanupResult, freed: number | null): string {
  const { removed, failed, skipped } = result;
  const total = removed.length + failed.length + skipped.length;
  const bad = [...failed, ...skipped];
  const parts = [
    bad.length > 0 ? `Removed ${removed.length} of ${total}` : `Removed ${plural(total, 'object')}`,
    ...(freed !== null ? [`freed ~${humanBytes(Math.max(0, freed))}`] : []),
    ...(bad.length > 0 ? [`couldn't remove ${nameList(bad.map((f) => f.name))} — ${bad[0].reason}`] : []),
  ];
  return parts.join(' · ');
}

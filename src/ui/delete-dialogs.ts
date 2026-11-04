import { removeAll, runCleanup } from '@docker/cascade';
import { removeContainer } from '@docker/containers';
import { removeImage, removeImageRefs } from '@docker/images';
import { downStack } from '@docker/stacks';
import type { AlsoChanges, ContainerInfo, ContainerUser, DeleteWorld, ImageInfo } from '@models/docker';
import {
  cleanupSummary,
  goingOf,
  planCleanup,
  planSize,
  type CleanupPick,
  type CleanupPlan,
  type CleanupReport,
  type CleanupResult,
} from '@utils/cleanup';
import {
  alsoFor,
  blockedReason,
  breaksStayers,
  leftovers,
  removalContainers,
  removalOf,
  removalTargets,
  settleRemoval,
  usageOf,
  type Leftovers,
  type Removal,
  type RemovalBlock,
  type RemovalPick,
} from '@utils/deletion';
import { reclaim, reclaimLabel } from '@utils/disk-usage';
import { errorMessage, humanBytes, nameList, plural } from '@utils/format';
import { imageLabel } from '@utils/nav-history';
import { NO_STACK, type Stack } from '@utils/stacks';
import { isActive } from '@utils/status';
import { cleanupDialog, removeEach, removing, type BulkTarget, type Cleanup } from '@ui/bulk-actions';
import type { ActionChoice, ActionDialog } from '@ui/containers/confirm-dialog';

/** What `d` says can't happen. Shown in the footer, and nothing opens. */
export interface Blocked {
  blocked: string;
}

/** What `d` comes to: a dialog, or the reason there is none. Never nothing. */
export type DeleteOutcome = ActionDialog | Blocked;

export const isBlocked = (o: DeleteOutcome): o is Blocked => 'blocked' in o;

const cannot = (name: string, reason: string): Blocked => ({ blocked: `Cannot delete ${name}: ${reason}` });

/** Nothing marked may go: the first reason, and that it holds for all of them. */
function allBlocked(blocks: RemovalBlock[]): Blocked {
  const { blocked } = cannot(blocks[0].name, blocks[0].reason);
  return { blocked: blocks.length === 1 ? blocked : `${blocked} (all ${blocks.length} marked)` };
}

/** What the marks leave out or the filter hides, after what a dialog says it deletes. */
function markedNotes(hidden: number, blocks: RemovalBlock[]): string[] {
  const notes: string[] = [];
  if (hidden > 0) notes.push(`${hidden} of them ${hidden === 1 ? 'is' : 'are'} hidden by the filter.`);
  if (blocks.length > 0) {
    notes.push(
      `${blocks.length} more marked can't be deleted and ${blocks.length === 1 ? 'stays' : 'stay'} marked: ${blocks[0].reason}.`,
    );
  }
  return notes;
}

// --- Containers and stacks ------------------------------------------------------------------------

/** How a removal's picks say what they do. */
interface RemovalWords {
  verb: string;
  /** Which of its leftovers a pick takes. */
  left: Leftovers;
  /** Lone containers are going: their networks are a choice too. */
  loose: boolean;
  subject: string;
}

function wordsFor(removal: Removal, left: Leftovers): RemovalWords {
  const going = removalContainers(removal);
  const onlyOne = going.length === 1 && removal.stacks.length === 0;
  return {
    verb: removal.containers.length === 0 ? 'Down' : 'Remove',
    left,
    loose: removal.containers.length > 0,
    subject: onlyOne ? 'it' : 'these',
  };
}

/** Runs a pick. A stack on its own reports failures as that stack's. */
function runPick(removal: Removal, left: Leftovers, pick: RemovalPick): Pick<ActionChoice, 'run' | 'also'> {
  const targets = removalTargets(removal, left, pick);
  const [stack] = removal.stacks;
  const onlyStack = removal.stacks.length === 1 && removal.containers.length === 0;
  return {
    run: () => (onlyStack ? downStack(stack.id, targets) : removeAll(targets)),
    also: alsoFor(targets),
  };
}

/** An image only loses a tag when it has others: a count of images would say more than goes. */
function imageCounts({ images }: Leftovers): string[] {
  const whole = images.filter((i) => i.whole).length;
  const tags = images.length - whole;
  return [...(whole > 0 ? [plural(whole, 'image')] : []), ...(tags > 0 ? [plural(tags, 'image tag')] : [])];
}

function imagePhrase(left: Leftovers): string {
  const { images } = left;
  if (images.length !== 1) return imageCounts(left).join(', ') || plural(0, 'image');
  return images[0].whole ? `image ${images[0].name}` : `tag ${images[0].name}`;
}

/** What the plain pick removes and keeps. Named volumes and images are never in it. */
function keepPick(removal: Removal, words: RemovalWords, key: string): ActionChoice {
  const going = removalContainers(removal);
  const networks = words.left.stackNetworks.length;
  const parts = [plural(going.length, 'container'), ...(networks > 0 ? [plural(networks, 'network')] : [])];
  const active = going.filter((c) => isActive(c.status)).length;
  const keep = words.loose ? 'volumes, images, networks' : 'volumes, images';
  return {
    key,
    label: words.verb,
    detail: `${active > 0 ? 'stop and ' : ''}remove ${parts.join(', ')} · keep ${keep}`,
    danger: true,
    ...runPick(removal, words.left, {}),
    ...progress(removal),
  };
}

/** `rm -v` / `down -v`: anonymous volumes nothing else mounts, and what a stack's own project made. */
function volumesPick(removal: Removal, words: RemovalWords, key: string): ActionChoice {
  const { anonymous, stackVolumes } = words.left;
  const n = anonymous.length + stackVolumes.length;
  const stacks = removal.stacks.length > 0;
  const what = stacks ? plural(n, 'volume') : plural(n, 'anonymous volume');
  return {
    key,
    label: `${words.verb} -v`,
    detail: `also delete ${words.subject === 'it' ? 'its ' : ''}${what}`,
    danger: true,
    ...(n === 0 ? { disabled: stacks ? 'no volumes' : 'no anonymous volumes (named ones are kept)' } : {}),
    ...runPick(removal, words.left, { volumes: true }),
    ...progress(removal),
  };
}

function imagesPick(removal: Removal, words: RemovalWords): ActionChoice {
  const none = words.subject === 'it' ? 'its image has other users or tags' : 'no image only these use';
  return {
    key: 'i',
    label: `${words.verb} + image`,
    detail: `also delete ${imagePhrase(words.left)}`,
    danger: true,
    ...(words.left.images.length === 0 ? { disabled: none } : {}),
    ...runPick(removal, words.left, { images: true }),
    ...progress(removal),
  };
}

/** The explicit choice for named data: its line says how much of what. */
function everythingPick(removal: Removal, words: RemovalWords): ActionChoice {
  const { anonymous, stackVolumes, volumes, networks } = words.left;
  const parts = [
    ...(stackVolumes.length + volumes.length > 0
      ? [plural(stackVolumes.length + volumes.length, 'named volume')]
      : []),
    ...(anonymous.length > 0 ? [plural(anonymous.length, 'anonymous volume')] : []),
    ...(networks.length > 0 ? [plural(networks.length, 'network')] : []),
    ...imageCounts(words.left),
  ];
  return {
    key: 'a',
    label: `${words.verb} everything`,
    detail: `also delete ${parts.join(', ')}`,
    danger: true,
    ...(parts.length === 0
      ? { disabled: `nothing only ${words.subject === 'it' ? 'it uses' : 'these use'}` }
      : {}),
    ...runPick(removal, words.left, { volumes: true, images: true, named: true }),
    ...progress(removal),
  };
}

const removalCounts = ({ stacks, containers }: Removal): string =>
  [
    ...(stacks.length > 0 ? [plural(stacks.length, 'stack')] : []),
    ...(containers.length > 0 ? [plural(containers.length, 'container')] : []),
  ].join(' and ');

/** What the footer says while a removal runs, and once it's done. */
function progress({ stacks, containers }: Removal): Pick<ActionChoice, 'pending' | 'done'> {
  if (stacks.length === 1 && containers.length === 0) {
    return { pending: `Taking ${stacks[0].id} down…`, done: `Took ${stacks[0].id} down` };
  }
  if (stacks.length === 0 && containers.length === 1) {
    return { pending: `Removing ${containers[0].name}…`, done: `Removed ${containers[0].name}` };
  }
  const what = removalCounts({ stacks, containers });
  return { pending: `Removing ${what}…`, done: `Removed ${what}` };
}

/** Its own networks and volumes something else uses: they stay, whichever way it goes. */
function sharedNote(shared: number): string {
  if (shared === 0) return '';
  return ` ${plural(shared, 'network or volume')} shared with other containers ${shared === 1 ? 'stays' : 'stay'}.`;
}

export function stackSharedNote(stack: Stack, world: DeleteWorld): string {
  return sharedNote(leftovers({ stacks: [stack], containers: [] }, world).shared);
}

/** Lone containers going that compose says another, staying, depends on. Not a block: it's a warning. */
function neededByNote(removal: Removal): string {
  const going = new Set(removalContainers(removal).map((c) => c.id));
  const names = removal.containers.flatMap((c) =>
    (c.links ?? []).flatMap((l) =>
      l.relation === 'needed-by' && l.container && !going.has(l.container.id) ? [l.container.name] : [],
    ),
  );
  return names.length > 0 ? `${nameList([...new Set(names)])} depends on it.` : '';
}

function removalMessage(removal: Removal, left: Leftovers): string {
  const going = removalContainers(removal);
  const { stacks, containers } = removal;
  const active = going.filter((c) => isActive(c.status)).length;
  const names = [...stacks.map((s) => s.id), ...containers.map((c) => c.name)];
  const opening =
    stacks.length === 1 && containers.length === 0
      ? 'Its containers and networks will be removed.'
      : `${nameList(names)} will be permanently removed.`;
  const stop =
    active === 0
      ? ''
      : going.length === 1
        ? ' It is running: it stops first.'
        : ` ${active} running will be stopped first.`;
  const needed = neededByNote(removal);
  return `${opening}${stop}${sharedNote(left.shared)}${needed ? ` ${needed}` : ''}`;
}

function removalTitle({ stacks, containers }: Removal): string {
  if (stacks.length === 1 && containers.length === 0) return `Take stack ${stacks[0].id} down?`;
  if (stacks.length === 0 && containers.length === 1) return 'Remove container?';
  if (containers.length === 0) return `Take ${plural(stacks.length, 'stack')} down?`;
  return `Remove ${removalCounts({ stacks, containers })}?`;
}

/**
 * `d` on containers, stacks or a mix of them: one row or every marked one. `y` always keeps the data.
 * Each further pick takes more, and only `a` touches a named volume outside a stack's own.
 */
export function removalDialog(
  start: Removal,
  world: DeleteWorld,
  isHidden: (key: string) => boolean = () => false,
): DeleteOutcome {
  const { removal, blocked } = settleRemoval(start);
  if (removal.stacks.length + removal.containers.length === 0) return allBlocked(blocked);
  const left = leftovers(removal, world);
  const words = wordsFor(removal, left);
  const hidden =
    removal.stacks.filter((s) => isHidden(`s:${s.id}`)).length +
    removal.containers.filter((c) => isHidden(`c:${c.id}`)).length;
  return {
    title: removalTitle(removal),
    message: [removalMessage(removal, left), ...markedNotes(hidden, blocked)].join(' '),
    danger: true,
    choices: [
      keepPick(removal, words, 'y'),
      volumesPick(removal, words, 'v'),
      imagesPick(removal, words),
      everythingPick(removal, words),
    ],
  };
}

/** `d` on a stack. */
export function stackDialog(stack: Stack, world: DeleteWorld): DeleteOutcome {
  if (stack.id === NO_STACK) return cannot(stack.id, 'not a compose project');
  return removalDialog({ stacks: [stack], containers: [] }, world);
}

/** What `s` offers beside stopping: remove with or without volumes. Greyed when it can't go. */
export function stopRemovalChoices(start: Removal, world: DeleteWorld): ActionChoice[] {
  const { removal, blocked } = settleRemoval(start);
  const going = removal.stacks.length + removal.containers.length > 0;
  const left = leftovers(going ? removal : start, world);
  const words = wordsFor(going ? removal : start, left);
  const choices = [keepPick(start, words, 'd'), volumesPick(start, words, 'v')];
  return going ? choices : choices.map((c) => ({ ...c, disabled: blocked[0].reason }));
}

// --- Images, volumes and networks -----------------------------------------------------------------

/** How a list of images, volumes or networks deletes its rows. */
export interface DeleteKind<T> extends BulkTarget<T> {
  /** The containers using it, running or stopped. */
  usersOf: (item: T) => ContainerUser[];
  /** Why it can't go, whichever listed container uses it: a built-in network, a hidden user. */
  never?: (item: T, world: DeleteWorld) => string | null;
  /** What the dialog says goes, in place of `<name> will be permanently deleted.` */
  describe?: (item: T) => string;
  /** Taking its stopped users along can take their anonymous volumes too (`v`). */
  offersAnonymous?: boolean;
}

function usersIn(users: ContainerUser[], world: DeleteWorld): ContainerInfo[] {
  const ids = new Set(users.map((u) => u.id));
  return world.containers.filter((c) => ids.has(c.id));
}

const uniqueById = <U extends { id: string }>(users: U[]): U[] => [
  ...new Map(users.map((u) => [u.id, u])).values(),
];

/**
 * Why this row can't go, or null. In use by a stopped container doesn't block it: a dialog offers to
 * take that container along.
 */
function rowReason<T>(kind: DeleteKind<T>, item: T, world: DeleteWorld): string | null {
  return kind.never?.(item, world) ?? blockedReason(kind.usersOf(item), world);
}

/**
 * Removes the containers, then the rows. If a container won't go, the rows it was using stay: the
 * daemon doesn't protect a network from a stopped container, so deleting it would break that one.
 */
async function removeWithUsers<T>(
  kind: BulkTarget<T>,
  free: T[],
  taken: T[],
  containers: ContainerInfo[],
  world: DeleteWorld,
  pick: RemovalPick,
): Promise<void> {
  const removal = removalOf(containers);
  const errors: string[] = [];
  try {
    await removeAll(removalTargets(removal, leftovers(removal, world), pick));
  } catch (err) {
    errors.push(errorMessage(err));
  }
  try {
    await removeEach(kind, errors.length > 0 ? free : [...free, ...taken]);
  } catch (err) {
    errors.push(errorMessage(err));
  }
  if (errors.length > 0) throw new Error(errors.join('; '));
}

function alsoOfUsers(containers: ContainerInfo[], world: DeleteWorld, pick: RemovalPick): AlsoChanges {
  const removal = removalOf(containers);
  return alsoFor(removalTargets(removal, leftovers(removal, world), pick));
}

/** A pick that takes these rows and every stopped container using them. */
function takingUsers<T>(
  kind: BulkTarget<T>,
  free: T[],
  taken: T[],
  containers: ContainerInfo[],
  world: DeleteWorld,
  choice: Pick<ActionChoice, 'key' | 'label' | 'detail'>,
  pick: RemovalPick = {},
): ActionChoice {
  const what = plural(free.length + taken.length, kind.noun);
  return {
    ...choice,
    danger: true,
    run: () => removeWithUsers(kind, free, taken, containers, world, pick),
    also: alsoOfUsers(containers, world, pick),
    pending: `Removing ${what}, ${plural(containers.length, 'stopped container')}…`,
    done: `Removed ${what}, ${plural(containers.length, 'stopped container')}`,
  };
}

function anonymousOfUsers(containers: ContainerInfo[], world: DeleteWorld): number {
  return leftovers(removalOf(containers), world).anonymous.length;
}

/** `v`: taking the stopped users along, and the anonymous volumes only they mount. */
function anonymousPick<T>(
  kind: BulkTarget<T>,
  item: T,
  containers: ContainerInfo[],
  world: DeleteWorld,
): ActionChoice {
  const n = anonymousOfUsers(containers, world);
  return {
    ...takingUsers(
      kind,
      [],
      [item],
      containers,
      world,
      {
        key: 'v',
        label: 'With their volumes',
        detail: `also delete their ${plural(n, 'anonymous volume')}`,
      },
      { volumes: true },
    ),
    ...(n === 0 ? { disabled: 'no anonymous volumes' } : {}),
  };
}

/** `d` on one row: unused goes on `y`; used only by stopped containers, `y` takes them along. */
export function rowDialog<T>(kind: DeleteKind<T>, item: T, world: DeleteWorld): DeleteOutcome {
  const name = kind.nameOf(item);
  const reason = rowReason(kind, item, world);
  if (reason) return cannot(name, reason);

  const users = uniqueById(kind.usersOf(item));
  const title = `Remove ${kind.noun}?`;
  const opening = kind.describe?.(item) ?? `${name} will be permanently deleted.`;
  if (users.length === 0) {
    return {
      title,
      message: opening,
      danger: true,
      choices: [{ key: 'y', label: 'Yes, proceed', danger: true, run: () => kind.remove(item) }],
    };
  }

  const containers = usersIn(users, world);
  const stopped = plural(users.length, 'stopped container');
  return {
    title,
    message: `${opening} So will its ${stopped}: ${nameList(users.map((u) => u.name))}.`,
    danger: true,
    choices: [
      takingUsers(kind, [], [item], containers, world, {
        key: 'y',
        label: `Remove with ${stopped}`,
        detail: 'keep their volumes',
      }),
      ...(kind.offersAnonymous ? [anonymousPick(kind, item, containers, world)] : []),
    ],
  };
}

/**
 * `d` with rows marked. `y` takes the rows nothing uses, and never a container. `c` also takes those
 * used only by stopped containers, and those containers. What's left can't go and stays marked.
 */
export function markedDialog<T>(
  kind: DeleteKind<T>,
  items: T[],
  world: DeleteWorld,
  isHidden: (item: T) => boolean = () => false,
): DeleteOutcome {
  const blocks: RemovalBlock[] = [];
  const free: T[] = [];
  const taken: T[] = [];
  for (const item of items) {
    const reason = rowReason(kind, item, world);
    if (reason) blocks.push({ name: kind.nameOf(item), reason });
    else if (usageOf(kind.usersOf(item)) === 'free') free.push(item);
    else taken.push(item);
  }
  const deletable = [...free, ...taken];
  if (deletable.length === 0) return allBlocked(blocks);

  const names = (rows: T[]): string => nameList(rows.map(kind.nameOf));
  const opening =
    taken.length === 0
      ? `${names(free)} will be permanently deleted.`
      : `${free.length > 0 ? `Nothing uses ${names(free)}. ` : ''}Only stopped containers use ${names(taken)}.`;
  const notes = markedNotes(deletable.filter(isHidden).length, blocks);
  const title = `Remove ${plural(deletable.length, kind.noun)}?`;
  const message = [opening, ...notes].join(' ');

  if (taken.length === 0) {
    return {
      title,
      message,
      danger: true,
      choices: [{ key: 'y', label: 'Yes, proceed', danger: true, ...removing(kind, free) }],
    };
  }

  const containers = usersIn(uniqueById(taken.flatMap((item) => kind.usersOf(item))), world);
  return {
    title,
    message,
    danger: true,
    choices: [
      {
        key: 'y',
        label: 'Only the unused',
        detail: `delete ${plural(free.length, kind.noun)} · no container is touched`,
        danger: true,
        ...(free.length === 0 ? { disabled: 'every one is in use by a stopped container' } : {}),
        ...removing(kind, free),
      },
      takingUsers(kind, free, taken, containers, world, {
        key: 'c',
        label: 'With stopped containers',
        detail: `delete ${plural(deletable.length, kind.noun)}, ${plural(containers.length, 'stopped container')} · keep their volumes`,
      }),
    ],
  };
}

/** Most tags a dialog gives a key to: `y`, then the digits. */
const MAX_TAG_KEYS = 9;

/**
 * `d` on an image. One tag or none is like any other row. With several, `y` and the digits take one
 * tag each, which stays possible even while the image runs; the image itself goes on `a` once
 * nothing uses it, or on `c` / `v` with the stopped containers that do.
 */
export function imageDialog(img: ImageInfo, world: DeleteWorld, kind: DeleteKind<ImageInfo>): DeleteOutcome {
  if (img.tags.length <= 1) return rowDialog(kind, img, world);

  const untag = (tag: string, i: number): ActionChoice => ({
    key: i === 0 ? 'y' : String(i + 1),
    label: `Untag ${tag}`,
    detail: 'the image stays',
    danger: true,
    run: () => removeImageRefs([tag]),
    done: `Untagged ${tag}`,
  });
  const untags = img.tags.slice(0, MAX_TAG_KEYS).map(untag);
  const more = img.tags.length - untags.length;
  const moreNote =
    more > 0 ? ` ${plural(more, 'more tag')} only ${more === 1 ? 'goes' : 'go'} with the image.` : '';
  const name = imageLabel(img);
  const title = 'Remove image?';
  const users = uniqueById(img.users);
  const usage = usageOf(users);

  if (usage === 'free') {
    return {
      title,
      message: `${name} has ${plural(img.tags.length, 'tag')}.${moreNote}`,
      danger: true,
      choices: [
        ...untags,
        {
          key: 'a',
          label: 'Remove image',
          detail: `and all ${plural(img.tags.length, 'tag')}`,
          danger: true,
          run: () => removeImage(img.id, img.tags),
        },
      ],
    };
  }

  const reason = blockedReason(users, world);
  if (usage === 'running' || reason) {
    return {
      title,
      message: `${name}: ${reason}. The image stays, only a tag can go.${moreNote}`,
      danger: true,
      choices: untags,
    };
  }

  const containers = usersIn(users, world);
  const stopped = plural(users.length, 'stopped container');
  return {
    title,
    message: `${name} has ${plural(img.tags.length, 'tag')}, and ${stopped} ${users.length === 1 ? 'uses' : 'use'} it: ${nameList(users.map((u) => u.name))}.${moreNote}`,
    danger: true,
    choices: [
      ...untags,
      takingUsers(kind, [], [img], containers, world, {
        key: 'c',
        label: `Remove with ${stopped}`,
        detail: `all ${plural(img.tags.length, 'tag')} · keep their volumes`,
      }),
      anonymousPick(kind, img, containers, world),
    ],
  };
}

// --- What `D` deletes by kind, where rows aren't resources ---------------------------------------

const isStopped = (c: ContainerInfo): boolean => !isActive(c.status) && c.status !== 'removing';

const CONTAINER_CLEANUPS: Cleanup<ContainerInfo>[] = [
  {
    key: 'o',
    label: 'One-off',
    detail: 'what `compose run` left behind',
    matches: (c) => c.compose?.oneoff === true,
  },
  { key: 'u', label: 'All stopped', detail: 'every stopped container', matches: () => true },
];

const containerCleanup: BulkTarget<ContainerInfo> = {
  noun: 'container',
  nameOf: (c) => c.name,
  // Not forced: one started since the poll is refused, not killed.
  remove: (c) => removeContainer(c.id, { force: false }),
  cleanupNote: 'Removed for good, their volumes kept; nothing running is touched.',
};

/** `D` on Containers, among the rows shown. One another container runs inside of stays. */
export function containerCleanupDialog(shown: ContainerInfo[], filtered: boolean): ActionDialog {
  const pool = shown.filter((c) => isStopped(c) && breaksStayers([c]).length === 0);
  return cleanupDialog(containerCleanup, CONTAINER_CLEANUPS, pool, filtered ? shown.length : undefined);
}

const STACK_CLEANUPS: Cleanup<Stack>[] = [
  { key: 'u', label: 'Stopped stacks', detail: 'every stack with nothing running', matches: () => true },
];

/** `D` on Stacks: the stopped ones among those shown whole. Taken down, volumes kept. */
export function stackCleanupDialog(whole: Stack[], world: DeleteWorld, filtered: boolean): ActionDialog {
  const targetsOf = (stack: Stack) => {
    const removal: Removal = { stacks: [stack], containers: [] };
    return removalTargets(removal, leftovers(removal, world));
  };
  const target: BulkTarget<Stack> = {
    noun: 'stack',
    nameOf: (s) => s.id,
    // Not `downStack`: the failure already says which stack, so its cause stays on screen.
    remove: (s) => removeAll(targetsOf(s)),
    also: (stacks) => stacks.map((s) => alsoFor(targetsOf(s))).reduce((a, b) => ({ ...a, ...b }), {}),
    cleanupNote: 'Taken down, their volumes and images kept; nothing running is touched.',
  };
  const pool = whole.filter(
    (s) => !s.isLive && settleRemoval({ stacks: [s], containers: [] }).blocked.length === 0,
  );
  return cleanupDialog(target, STACK_CLEANUPS, pool, filtered ? whole.length : undefined);
}

// --- What `d` deletes in the Cleanup view ---------------------------------------------------------

/** How the Cleanup view hears about a run. */
export interface ReclaimHooks {
  /** It's about to start. */
  started: () => void;
  /** It's over: what stays marked, and why. */
  settled: (result: CleanupResult) => void;
  /** Bytes it freed, read once the listings are fresh. Null when the disk figures couldn't be. */
  freed: () => number | null;
}

const frees = (plan: CleanupPlan, report: CleanupReport): string =>
  reclaimLabel(reclaim(report.model, goingOf(plan.rows)));

/** What a pick's line says goes: objects, then the figure. */
function pickDetail(plan: CleanupPlan, report: CleanupReport): string {
  const taken = plan.containers.length - plan.rows.filter((r) => r.object === 'container').length;
  const named = plan.rows.filter((r) => r.dataAtRisk);
  const parts = [
    plural(planSize(plan), 'object'),
    ...(taken > 0 ? [`with ${plural(taken, 'stopped container')}`] : []),
    `frees ${frees(plan, report)}`,
    ...(named.length > 0
      ? [
          `${plural(named.length, 'named volume')} (${humanBytes(named.reduce((n, r) => n + r.ownBytes, 0))}): ${nameList(named.map((r) => r.name))}`,
        ]
      : []),
  ];
  return parts.join(' · ');
}

function reclaimChoice(
  plan: CleanupPlan,
  report: CleanupReport,
  hooks: ReclaimHooks,
  choice: { key: CleanupPick; label: string; none: string },
): ActionChoice {
  let result: CleanupResult = { removed: [], failed: [], skipped: [] };
  const summary = (): string => cleanupSummary(result, hooks.freed());
  return {
    key: choice.key,
    label: choice.label,
    detail: pickDetail(plan, report),
    danger: true,
    ...(planSize(plan) === 0 ? { disabled: choice.none } : {}),
    run: async () => {
      hooks.started();
      result = await runCleanup(plan);
      hooks.settled(result);
      if (result.failed.length + result.skipped.length > 0) throw new Error(summary());
    },
    pending: `Cleaning up ${plural(planSize(plan), 'object')}…`,
    done: summary,
    failed: summary,
  };
}

/**
 * `d` in the Cleanup view: the marked rows, or the one under the cursor. Each pick goes further: `y`
 * needs no other container and no named volume, `c` takes the stopped containers along, `a` the named
 * volumes too, and says which. A pick that adds nothing to the one before isn't offered.
 */
export function reclaimDialog(
  keys: string[],
  report: CleanupReport,
  world: DeleteWorld,
  hooks: ReclaimHooks,
  isHidden: (key: string) => boolean = () => false,
): DeleteOutcome {
  const plans = {
    y: planCleanup(keys, report, world, 'y'),
    c: planCleanup(keys, report, world, 'c'),
    a: planCleanup(keys, report, world, 'a'),
  };
  if (plans.a.rows.length === 0) return allBlocked(plans.a.blocked);

  const everything = plans.a;
  const rebuild = everything.rows.filter((r) => r.rebuild).map((r) => r.name);
  const { upTo } = reclaim(report.model, goingOf(everything.rows));
  const message = [
    // Each pick's line says how many: this says how far they can go.
    `${plural(everything.rows.length, 'object')} can go, for good.`,
    ...(rebuild.length > 0 ? [`To get back, ${nameList(rebuild)} must be rebuilt.`] : []),
    ...(upTo > 0 ? [`Up to ${humanBytes(upTo)} more goes only once the build cache does.`] : []),
    ...markedNotes(everything.rows.filter((r) => isHidden(r.key)).length, everything.blocked),
  ].join(' ');

  const choices = [
    reclaimChoice(plans.y, report, hooks, {
      key: 'y',
      label: 'Delete',
      none: 'each needs a stopped container or holds a named volume',
    }),
    ...(plans.c.rows.length > plans.y.rows.length
      ? [
          reclaimChoice(plans.c, report, hooks, {
            key: 'c',
            label: 'With stopped containers',
            none: '',
          }),
        ]
      : []),
    ...(plans.a.rows.length > plans.c.rows.length
      ? [reclaimChoice(plans.a, report, hooks, { key: 'a', label: 'With named volumes', none: '' })]
      : []),
  ];
  return {
    title: `Clean up ${plural(everything.rows.length, 'object')}?`,
    message,
    danger: true,
    choices,
  };
}

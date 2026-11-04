import { removeContainer, stopContainer } from '@docker/containers';
import { removeImageRefs } from '@docker/images';
import { pruneBuildCache } from '@docker/disk';
import { removeNetwork } from '@docker/networks';
import { removeVolume } from '@docker/volumes';
import {
  CACHE_KEY,
  shortReason,
  type CleanupPlan,
  type CleanupResult,
  type CleanupStep,
} from '@utils/cleanup';
import type { RemovalTargets } from '@utils/deletion';
import { errorMessage } from '@utils/format';

export interface Failure {
  name: string;
  reason: string;
}

/**
 * Runs `act` on every target, a wave at a time and each wave in parallel. A failure doesn't stop
 * the rest — a half-stopped stack is worse than a stack with one stubborn container.
 */
export async function inWaves<T>(
  waves: T[][],
  act: (t: T) => Promise<void>,
  nameOf: (t: T) => string,
): Promise<Failure[]> {
  const failures: Failure[] = [];
  for (const wave of waves) {
    const results = await Promise.allSettled(wave.map((t) => act(t)));
    results.forEach((r, i) => {
      if (r.status === 'rejected') failures.push({ name: nameOf(wave[i]), reason: errorMessage(r.reason) });
    });
  }
  return failures;
}

/** One error for everything that failed: which ones, and the first reason (the rest are usually alike). */
export function throwIfFailed(subject: string | undefined, verb: string, failures: Failure[]): void {
  if (failures.length === 0) return;
  const names = [...new Set(failures.map((f) => f.name))].join(', ');
  const lead = subject ? `${subject}: couldn't` : "Couldn't";
  throw new Error(`${lead} ${verb} ${names} — ${shortReason(failures[0].reason)}`);
}

const one = <T>(items: T[]): T[][] => items.map((item) => [item]);

/**
 * Removes what a deletion takes, in the only order the daemon allows: stop the running containers
 * gracefully, remove them, then what they were using. Containers go one at a time: `rm -v` keeps a
 * volume another container mounts, so two going at once could each leave it to the other.
 *
 * Only what `stop` lists is forced, since the dialog said it stops: a poll's "stopped" may be stale,
 * so one started since is refused, not killed. A failure doesn't stop the rest, except that once a
 * container has failed to go, networks and images stay: the daemon doesn't protect a network from a
 * stopped container, and an image's tags go by name before its ID is refused. Volumes still run,
 * because the daemon refuses those itself.
 */
export async function removeAll(targets: RemovalTargets, subject?: string): Promise<void> {
  const { stop, containers, anonymousVolumes, networks, volumes, images } = targets;
  const stopping = new Set(stop.flat().map((m) => m.id));
  const stopFailures = await inWaves(
    stop,
    (m) => stopContainer(m.id),
    (m) => m.name,
  );
  const stuck = await inWaves(
    one(containers),
    (m) => removeContainer(m.id, { volumes: anonymousVolumes, force: stopping.has(m.id) }),
    (m) => m.name,
  );
  const held = stuck.length > 0;
  const failures = [
    ...stopFailures,
    ...stuck,
    ...(held
      ? []
      : await inWaves(
          [networks],
          (n) => removeNetwork(n.id),
          (n) => n.name,
        )),
    ...(await inWaves([volumes], removeVolume, (name) => name)),
    ...(held
      ? []
      : await inWaves(
          one(images),
          (img) => removeImageRefs(img.refs),
          (img) => img.name,
        )),
  ];
  throwIfFailed(subject, 'remove', failures);
}

/**
 * Removes what a clean-up took, in the only order that frees everything: containers, so what they used
 * can go; networks and volumes; images, children first; the build cache last, since an image holds its
 * records until it's gone. Nothing is forced and nothing stopped, so a container started since the
 * screen was drawn is refused, not killed. A failure doesn't stop the rest, except for what needed
 * that container gone. Never rejects: what it did is the result.
 */
export async function runCleanup(plan: CleanupPlan): Promise<CleanupResult> {
  const result: CleanupResult = { removed: [], failed: [], skipped: [] };
  const stuck = new Map<string, string>();

  const attempt = async <T extends CleanupStep>(step: T, act: (s: T) => Promise<void>): Promise<void> => {
    const blocker = step.requires.find((id) => stuck.has(id));
    if (blocker) {
      const reason = `${stuck.get(blocker) ?? 'a container'} couldn't go`;
      result.skipped.push({ key: step.key, name: step.name, reason });
      return;
    }
    try {
      await act(step);
      result.removed.push(step.key);
    } catch (err) {
      result.failed.push({ key: step.key, name: step.name, reason: shortReason(errorMessage(err)) });
    }
  };

  for (const step of plan.containers) {
    await attempt(step, (c) => removeContainer(c.id, { force: false }));
    if (result.failed.some((f) => f.key === step.key)) stuck.set(step.id, step.name);
  }
  await Promise.all(plan.networks.map((step) => attempt(step, (n) => removeNetwork(n.id))));
  await Promise.all(plan.volumes.map((step) => attempt(step, (v) => removeVolume(v.id))));
  for (const step of plan.images) await attempt(step, (img) => removeImageRefs(img.refs));
  if (plan.cache) {
    const cache = { key: CACHE_KEY, id: CACHE_KEY, name: 'build cache', requires: [] };
    await attempt(cache, () => pruneBuildCache());
  }
  return result;
}

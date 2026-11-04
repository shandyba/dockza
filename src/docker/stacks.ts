import { killContainer, restartContainer, startContainer, stopContainer } from '@docker/containers';
import { inWaves, removeAll, throwIfFailed } from '@docker/cascade';
import type { RemovalTargets } from '@utils/deletion';

/** A container a stack action works on: its ID to act, its name to report a failure by. */
export interface StackMember {
  id: string;
  name: string;
}

const memberName = (m: StackMember): string => m.name;

export async function stopStack(project: string, waves: StackMember[][]): Promise<void> {
  throwIfFailed(`Stack ${project}`, 'stop', await inWaves(waves, (m) => stopContainer(m.id), memberName));
}

export async function startStack(project: string, waves: StackMember[][]): Promise<void> {
  throwIfFailed(`Stack ${project}`, 'start', await inWaves(waves, (m) => startContainer(m.id), memberName));
}

export async function restartStack(project: string, waves: StackMember[][]): Promise<void> {
  throwIfFailed(
    `Stack ${project}`,
    'restart',
    await inWaves(waves, (m) => restartContainer(m.id), memberName),
  );
}

export async function killStack(project: string, members: StackMember[]): Promise<void> {
  throwIfFailed(`Stack ${project}`, 'kill', await inWaves([members], (m) => killContainer(m.id), memberName));
}

/** `docker compose down`, by the Docker API: what it takes is settled by the pick (see `removeAll`). */
export async function downStack(project: string, targets: RemovalTargets): Promise<void> {
  await removeAll(targets, `Stack ${project}`);
}

import { killStack, restartStack, startStack, stopStack, type StackMember } from '@docker/stacks';
import type { ContainerInfo, DeleteWorld } from '@models/docker';
import { plural } from '@utils/format';
import { isActive } from '@utils/status';
import { serviceContainers, startWaves, type Stack } from '@utils/stacks';
import type { ActionDialog } from '@ui/containers/confirm-dialog';
import { stackSharedNote, stopRemovalChoices } from '@ui/delete-dialogs';

const members = (cs: Array<Pick<ContainerInfo, 'id' | 'name'>>): StackMember[] =>
  cs.map(({ id, name }) => ({ id, name }));

/** Dependencies first, the way compose starts a project. */
const startOrder = (cs: ContainerInfo[]): StackMember[][] => startWaves(cs).map(members);

/** Dependents first, the way compose stops one. */
const stopOrder = (cs: ContainerInfo[]): StackMember[][] => startOrder(cs).reverse();

const running = (stack: Stack): ContainerInfo[] => stack.services.filter((c) => isActive(c.status));

/** `s` on a live stack: stop it, or take it down with or without its volumes. */
export function stackStopDialog(stack: Stack, world: DeleteWorld): ActionDialog {
  const live = running(stack);
  return {
    title: `Stop stack ${stack.id}?`,
    message: `${live.length} of ${plural(stack.services.length, 'service')} running.${stackSharedNote(stack, world)}`,
    danger: true,
    choices: [
      {
        key: 'y',
        label: 'Stop',
        detail: 'keep its containers and data',
        run: () => stopStack(stack.id, stopOrder(live)),
        pending: `Stopping ${stack.id}…`,
      },
      ...stopRemovalChoices({ stacks: [stack], containers: [] }, world),
    ],
  };
}

/** `docker compose restart`: every service, stopped ones included; not the `compose run` leftovers. */
export function stackRestartDialog(stack: Stack): ActionDialog {
  const services = serviceContainers(stack).filter((c) => c.status !== 'dead' && c.status !== 'removing');
  return {
    title: `Restart stack ${stack.id}?`,
    message: `${plural(services.length, 'service')} will be restarted.`,
    choices: [
      {
        key: 'y',
        label: 'Yes',
        run: () => restartStack(stack.id, startOrder(services)),
        pending: `Restarting ${stack.id}…`,
      },
    ],
  };
}

export function stackKillDialog(stack: Stack): ActionDialog {
  const live = running(stack);
  return {
    title: `Kill stack ${stack.id}?`,
    message: `${plural(live.length, 'running service')} will be killed (SIGKILL).`,
    danger: true,
    choices: [
      { key: 'y', label: 'Yes, proceed', danger: true, run: () => killStack(stack.id, members(live)) },
    ],
  };
}

/** `docker compose start`: its stopped services, dependencies first. Null when none can start. */
export function stackStart(stack: Stack): { count: number; run: () => Promise<void> } | null {
  const stopped = serviceContainers(stack).filter((c) => c.status === 'exited' || c.status === 'created');
  if (stopped.length === 0) return null;
  return { count: stopped.length, run: () => startStack(stack.id, startOrder(stopped)) };
}

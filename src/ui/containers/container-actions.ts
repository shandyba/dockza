import { killContainer, restartContainer, stopContainer } from '@docker/containers';
import type { ContainerInfo, DeleteWorld } from '@models/docker';
import { removalOf } from '@utils/deletion';
import type { ActionDialog } from '@ui/containers/confirm-dialog';
import { stopRemovalChoices } from '@ui/delete-dialogs';

/** `s`: stopping deletes nothing, so the ways to stop *and* clean up sit next to it. */
export function containerStopDialog(c: ContainerInfo, world: DeleteWorld): ActionDialog {
  return {
    title: 'Stop container?',
    message: `${c.name} is ${c.status}.`,
    danger: true,
    choices: [
      { key: 'y', label: 'Stop', detail: 'keep the container and its data', run: () => stopContainer(c.id) },
      ...stopRemovalChoices(removalOf([c]), world),
    ],
  };
}

export function containerRestartDialog(c: ContainerInfo): ActionDialog {
  return {
    title: 'Restart container?',
    message: `${c.name} will be restarted.`,
    choices: [{ key: 'y', label: 'Yes', run: () => restartContainer(c.id) }],
  };
}

export function containerKillDialog(c: ContainerInfo): ActionDialog {
  return {
    title: 'Kill container?',
    message: `${c.name} will be killed (SIGKILL).`,
    danger: true,
    choices: [{ key: 'y', label: 'Yes, proceed', danger: true, run: () => killContainer(c.id) }],
  };
}

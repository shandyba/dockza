import type { AlsoChanges } from '@models/docker';
import { errorMessage } from '@utils/format';
import type { ActionDialog, ConfirmDialog } from '@ui/containers/confirm-dialog';
import { isBlocked, type DeleteOutcome } from '@ui/delete-dialogs';
import type { RunMutation } from '@ui/widgets';

interface RunnerDeps {
  dialog: ConfirmDialog;
  runMutation: RunMutation;
  /** Back to the tab's list, once a dialog is answered or an action done. */
  refocus: () => void;
  info: (message: string) => void;
  error: (message: string) => void;
}

interface RunOptions {
  also?: AlsoChanges;
  /** Said in the footer as it starts, for one that takes a while. */
  pending?: string;
  /** Said in the footer once it succeeded; a function is read once the listings are fresh. */
  done?: string | (() => string);
  /** Said in the footer in place of the error, read the same way. */
  failed?: () => string;
}

/**
 * The one way a tab asks about a mutation and runs it: the dialog, `runMutation`, what the footer
 * says about it, and the focus coming back. No tab has its own.
 */
export class ActionRunner {
  constructor(private readonly deps: RunnerDeps) {}

  /** A dialog, each of whose choices runs on its own key. */
  confirm(dialog: ActionDialog): void {
    this.deps.dialog.choose({
      ...dialog,
      choices: dialog.choices.map(({ run, also, pending, done, failed, ...choice }) => ({
        ...choice,
        onPick: () =>
          this.run(run, {
            ...(also ? { also } : {}),
            ...(pending ? { pending } : {}),
            ...(done ? { done } : {}),
            ...(failed ? { failed } : {}),
          }),
      })),
      onCancel: this.deps.refocus,
    });
  }

  /** What `d` came to: the reason nothing can go, or, after `before` (a panel closing), the dialog. */
  offer(outcome: DeleteOutcome, before?: () => void): void {
    if (isBlocked(outcome)) {
      this.deps.error(outcome.blocked);
      return;
    }
    before?.();
    this.confirm(outcome);
  }

  /** A mutation that needs no asking. */
  run(action: () => Promise<void>, { also, pending, done, failed }: RunOptions = {}): void {
    if (pending) this.deps.info(pending);
    void this.deps
      .runMutation(action, also)
      .then(() => {
        if (done) this.deps.info(typeof done === 'function' ? done() : done);
      })
      .catch((err: unknown) => this.deps.error(failed ? failed() : errorMessage(err)))
      .finally(this.deps.refocus);
  }
}

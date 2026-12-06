/**
 * The checkout lease: who holds a worktree, and the one way to claim it for removal
 * (`IIsolationStore.withCheckoutRemoval`). Holders are read, never stored: a run that can
 * still act on the checkout, a start handed it that has not been admitted yet, or an
 * ended run's open asks or waits that will hand it on. An older binary on the same
 * database writes runs, starts and asks but no holder row, so a stored holder would need
 * this read as a fallback for ever. The removal claim on the registration is the one
 * stored state.
 */
import type { WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';

/**
 * When a cleanup sweep stops counting a failed run as a holder: once its outcome is
 * settled by Git integration or an eligible PR covering its local tips, or once the run
 * has been inactive longer than the sweep's stale window. The run row itself is never
 * touched. Content checks decide this; the lease only applies it.
 */
export type FailedRunRelease = { kind: 'settled' } | { kind: 'stale'; staleDays: number };

/**
 * A checkout promised to a start that has not been admitted yet: a start already handed
 * it, or the open asks or waits of the run that recorded it (`asks_checkout`), which hand
 * it over once they settle or are met.
 */
export type WaitingHandoff =
  | ({
      receiptId: string;
      bindingId: string;
      /** The run whose estate holds the handed checkout (`checkout_from.runId`). */
      fromRunId: string;
    } & (
      | { waitingFor: 'preparation' }
      // Prepared and queued for a resource slot; `archon trigger withdraw` takes `requestId`.
      | { waitingFor: 'capacity'; requestId: string }
    ))
  // No start exists yet: the run's asks are open, or its waits are.
  | { waitingFor: 'asks' | 'waits'; fromRunId: string; itemKey: string };

/** Who holds a checkout, with the text every surface shows for it. */
export type CheckoutHolder =
  | { reason: 'live_run'; display: string; runId: string; runStatus: WorkflowRunStatus }
  | ({ reason: 'pending_handoff'; display: string } & WaitingHandoff);

export function runHolder(run: { id: string; status: WorkflowRunStatus }): CheckoutHolder {
  return {
    reason: 'live_run',
    display: `run ${run.id.slice(0, 8)} is ${run.status}`,
    runId: run.id,
    runStatus: run.status,
  };
}

export function handoffHolder(handoff: WaitingHandoff): CheckoutHolder {
  return { reason: 'pending_handoff', display: handoffDisplay(handoff), ...handoff };
}

function handoffDisplay(handoff: WaitingHandoff): string {
  const from = `run ${handoff.fromRunId.slice(0, 8)}`;
  switch (handoff.waitingFor) {
    case 'capacity':
      return `start request ${handoff.requestId} handed this checkout by ${from} is queued (archon trigger withdraw ${handoff.requestId} releases it)`;
    case 'preparation':
      return `a start handed this checkout by ${from} is being prepared (receipt ${handoff.receiptId}, binding ${handoff.bindingId})`;
    case 'asks':
      return `${from} left open asks that will hand over this checkout (answer or withdraw them; archon workflow runs --item ${handoff.itemKey} lists them)`;
    case 'waits':
      return `${from} left open waits that will hand over this checkout (archon workflow runs --item ${handoff.itemKey} lists them)`;
  }
}

/** The identifiers a log line records for a holder. */
export function holderLogFields(holder: CheckoutHolder): Record<string, string> {
  if (holder.reason === 'live_run') return { runId: holder.runId, runStatus: holder.runStatus };
  const { reason: _reason, display: _display, ...handoff } = holder;
  return handoff;
}

/**
 * Refuses reusing `workingPath` for a new start while it is promised to another (`holder`,
 * read with `handoffOnly`). The promised start itself continues its lane's checkout and
 * never asks to reuse one.
 */
export function refusePromisedCheckout(workingPath: string, holder: CheckoutHolder | null): void {
  if (!holder) return;
  throw new Error(
    `Cannot reuse worktree at '${workingPath}': ${holder.display}. ` +
      'Start on another branch, or once that hand-off is done.'
  );
}

/**
 * What a removal claim reads once it is committed. `force` skips the holder read and
 * nothing else. `release` is the caller's content checks' settlement of a failed run.
 */
export type CheckoutRemovalLease = { force: true } | { force?: false; release?: FailedRunRelease };

/** A removal claim's outcome: refused because the checkout is held, or `remove`'s result. */
export type CheckoutRemoval<T> =
  | { kind: 'held'; holder: CheckoutHolder }
  | { kind: 'claimed'; result: T };

/** A removal refused because the checkout is held; for callers whose refusal is a failure. */
export class CheckoutHeldError extends Error {
  constructor(readonly holder: CheckoutHolder) {
    super(`${holder.display}; checkout kept`);
    this.name = 'CheckoutHeldError';
  }
}

/** `remove`'s result, or a CheckoutHeldError naming the holder. */
export function claimedOrThrow<T>(removal: CheckoutRemoval<T>): T {
  if (removal.kind === 'held') throw new CheckoutHeldError(removal.holder);
  return removal.result;
}

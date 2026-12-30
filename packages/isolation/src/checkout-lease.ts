/**
 * The checkout lease: who holds a worktree, and the one way to claim it for removal
 * (`IIsolationStore.withCheckoutRemoval`). Holders are read, never stored: a run that can
 * still act on the checkout, a start handed it that has not been admitted yet, or an
 * ended run's open asks or waits that will hand it on. An older binary on the same
 * database writes runs, starts and asks but no holder row, so a stored holder would need
 * this read as a fallback for ever. The removal claim on the registration is the one
 * stored state.
 */
import { checkoutRelease } from '@archon/workflows/schemas/binding-refusal';
import type { CheckoutHeld, HandoffWait } from '@archon/workflows/schemas/checkout-held';
import { startText } from '@archon/workflows/start-commands';
import type { WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import type { IIsolationStore } from './store';
import { sameWorktreeRegistration, WorktreeRegistrationChangedError } from './types';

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
 * it over once they settle or are met. Its `waitingFor` values are `HANDOFF_WAITS`, which a
 * stored refusal also uses.
 */
export type WaitingHandoff = { waitingFor: HandoffWait } & (
  | ({
      receiptId: string;
      bindingId: string;
      /** The run whose estate holds the handed checkout (`checkout_from.runId`). */
      fromRunId: string;
    } & ( // `startId` is null for a start an older binary recorded without one.
      | { waitingFor: 'preparation'; startId: string | null }
      // Prepared and queued for a resource slot; `archon start withdraw --start` takes
      // `requestId`.
      | { waitingFor: 'capacity'; requestId: string }
    ))
  // No start exists yet: the run's asks are open, or its waits are.
  | { waitingFor: 'asks' | 'waits'; fromRunId: string; itemKey: string }
);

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

/** The facts of a holder that a refused start stores (`checkoutHeldSchema`). */
export function checkoutHeldBy(holder: CheckoutHolder): CheckoutHeld {
  if (holder.reason === 'live_run') return { runId: holder.runId };
  return {
    runId: holder.fromRunId,
    waitingFor: holder.waitingFor,
    ...('itemKey' in holder ? { itemKey: holder.itemKey } : {}),
    ...('requestId' in holder ? { requestId: holder.requestId } : {}),
  };
}

function handoffDisplay(handoff: WaitingHandoff): string {
  const release = checkoutRelease({ ...handoff, runId: handoff.fromRunId }) ?? '';
  const from = `run ${handoff.fromRunId.slice(0, 8)}`;
  switch (handoff.waitingFor) {
    case 'capacity':
      return `${startText({ startId: handoff.requestId })} handed this checkout by ${from} is queued (${release})`;
    case 'preparation':
      return `${startText(handoff)} handed this checkout by ${from} is being prepared`;
    case 'asks':
      return `${from} left open asks that will hand over this checkout (${release})`;
    case 'waits':
      return `${from} left open waits that will hand over this checkout (${release})`;
  }
}

/** The identifiers a log line records for a holder. */
export function holderLogFields(holder: CheckoutHolder): Record<string, string | null> {
  if (holder.reason === 'live_run') return { runId: holder.runId, runStatus: holder.runStatus };
  const { reason: _reason, display: _display, ...handoff } = holder;
  return handoff;
}

/** A worktree promised to another start, which `holder` names. */
export interface PromisedCheckout {
  workingPath: string;
  holder: CheckoutHolder;
}

/** A start is refused a worktree it would reuse, because it is promised to another start. */
export class PromisedCheckoutError extends Error {
  readonly holder: CheckoutHolder;
  constructor({ workingPath, holder }: PromisedCheckout) {
    super(
      `Cannot reuse worktree at '${workingPath}': ${holder.display}. ` +
        'Start on another branch, or once that hand-off is done.'
    );
    this.name = 'PromisedCheckoutError';
    this.holder = holder;
  }
}

/**
 * Refuses reusing `workingPath` for a new start while it is promised to another (`holder`,
 * read with `handoffOnly`). The promised start itself continues its lane's checkout and
 * never asks to reuse one.
 */
export function refusePromisedCheckout(workingPath: string, holder: CheckoutHolder | null): void {
  if (holder) throw new PromisedCheckoutError({ workingPath, holder });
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

/** How a removal that found the checkout held names what kept it. */
export type HeldCheckoutReason = `${string}; checkout kept`;

export function heldCheckoutReason(holder: CheckoutHolder): HeldCheckoutReason {
  return `${holder.display}; checkout kept`;
}

/** `remove`'s result; a held checkout throws, naming the holder, for callers whose refusal is a failure. */
export function claimedOrThrow<T>(removal: CheckoutRemoval<T>): T {
  if (removal.kind === 'held') throw new Error(heldCheckoutReason(removal.holder));
  return removal.result;
}

/**
 * Retire the registration of a checkout whose directory is gone, through the lease. Another
 * route retiring the same registration first is the same outcome, not a conflict: the
 * claim fails on the destroyed row, and the row read after it says so. Any other change
 * to the registration still throws WorktreeRegistrationChangedError.
 */
export async function retireMissingCheckout(
  store: Pick<IIsolationStore, 'withCheckoutRemoval' | 'getById'>,
  observed: Parameters<IIsolationStore['withCheckoutRemoval']>[0]
): Promise<CheckoutRemoval<void>> {
  try {
    return await store.withCheckoutRemoval(observed, {}, markDestroyed => markDestroyed());
  } catch (error) {
    if (!(error instanceof WorktreeRegistrationChangedError)) throw error;
    const current = await store.getById(observed.id);
    if (current?.status === 'destroyed' && sameWorktreeRegistration(current, observed)) {
      return { kind: 'claimed', result: undefined };
    }
    throw error;
  }
}

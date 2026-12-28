/**
 * What `trigger fire` does once its receipt is accepted: draining the hosts its bindings name,
 * waiting on another process's preparation, and printing the receipt.
 */
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { ResourceStartDrainError } from '@archon/core/workflows/resource-start-drain-error';
import { isPreparationStageFailure } from '@archon/core/workflows/preparation-refusal';
import type {
  HeldStart,
  StartBindingInspection,
  StartReceiptInspection,
} from '@archon/workflows/resource-start-store';
import { refusedBindingRetryable } from '@archon/workflows/schemas/binding-refusal';
import { retryLine } from '@archon/workflows/trigger-commands';
import { recoverPreparationCommand } from '@archon/workflows/trigger-commands';
import { describeHolds, type Hold } from '@archon/workflows/schemas/hold';
import { drainFailureReasons } from '@archon/core/operations/queued-start-drain';
import { writeJsonLine } from '../utils/stdout';

/** The holds that keep the receipt's waiting starts, each once. */
export function receiptHolds(
  held: readonly HeldStart[],
  receiptId: string,
  bindings: readonly StartBindingInspection[]
): Hold[] {
  const holds = new Map<string, Hold>();
  for (const start of held) {
    const ours =
      start.kind === 'trigger'
        ? start.receiptId === receiptId &&
          bindings.some(binding => binding.bindingId === start.bindingId)
        : bindings.some(
            binding =>
              binding.requestStatus === 'queued' &&
              binding.disposition?.requestId === start.requestId
          );
    if (ours) for (const hold of start.holds) holds.set(hold.id, hold);
  }
  return [...holds.values()];
}

/**
 * How long `fire` waits for another process preparing its binding. Bounded because a
 * stopped owner looks the same as a slow one; past it the fire changes nothing and names
 * the owner.
 */
export const PREPARATION_WAIT: PreparationWait = { intervalMs: 250, timeoutMs: 60_000 };

export type PreparationWait = { intervalMs: number; timeoutMs: number };

/**
 * Another process's drain can claim the binding this fire just accepted, so the fire's own
 * drain leaves it alone. Wait for that preparation to end, so the fire reports its outcome
 * and fails as it would had it prepared the binding itself. A replay reports what is stored.
 * A binding that does not read is never prepared, so the fire fails naming it.
 */
export async function awaitOthersPreparation(
  host: WorkflowHost,
  receipt: { receiptId: string; replay: boolean },
  wait: PreparationWait
): Promise<void> {
  const { receiptId } = receipt;
  const deadline = Date.now() + wait.timeoutMs;
  for (;;) {
    const retained = await host.deps.store.getStartReceipt(receiptId);
    assertBindingsRead(receiptId, retained);
    const bindings = retained?.bindings ?? [];
    const preparing = bindings.filter(binding => binding.status === 'preparing');
    if (preparing.length === 0) {
      // This fire's own preparation failure already failed its drain.
      const failed = receipt.replay
        ? undefined
        : bindings.find(binding => isPreparationStageFailure(binding.error));
      if (failed)
        throw new Error(
          `Receipt ${receiptId} is retained, but another process's preparation of binding ${failed.bindingId} failed at ${failed.error}. Inspect that receipt before recovery.`
        );
      return;
    }
    if (Date.now() >= deadline) {
      for (const binding of preparing)
        process.stderr.write(
          `Another process (preparation owner ${binding.ownerId}) is still preparing binding ${binding.bindingId} of receipt ${receiptId}. If that process has stopped, run ${recoverPreparationCommand({ receipt: receiptId, binding: binding.bindingId, owner: String(binding.ownerId) })}, then drain the host.\n`
        );
      return;
    }
    await Bun.sleep(wait.intervalMs);
  }
}

function assertBindingsRead(receiptId: string, retained: StartReceiptInspection | null): void {
  const damaged = retained?.damagedBindings ?? [];
  if (damaged.length === 0) return;
  throw new Error(
    `Receipt ${receiptId} is retained, but binding(s) ${damaged.map(entry => entry.bindingId).join(', ')} do not read. Inspect that receipt before recovery.\n  The cause: ${damaged.map(entry => entry.error).join('; ')}`
  );
}

/** The retry offer of each binding of the receipt that a retry accepts (`refusedBindingRetryable`). */
function retryOffers(receiptId: string, bindings: readonly StartBindingInspection[]): string[] {
  return bindings
    .filter(refusedBindingRetryable)
    .map(
      binding =>
        `Binding ${binding.bindingId} was refused: ${retryLine(receiptId, binding.bindingId, binding.refusal)}.`
    );
}

/** The fired receipt, with the holds that keep its starts and how to retry a refused one. */
export async function writeFiredReceipt(host: WorkflowHost, receiptId: string): Promise<void> {
  const retained = await host.deps.store.getStartReceipt(receiptId);
  for (const offer of retryOffers(receiptId, retained?.bindings ?? []))
    process.stderr.write(`${offer}\n`);
  // A replayed delivery admitted before a hold has nothing held.
  const holds = receiptHolds(
    await host.deps.store.listHeldStarts(),
    receiptId,
    retained?.bindings ?? []
  );
  if (holds.length > 0)
    process.stderr.write(
      `This start is held by ${describeHolds(holds)}; it waits until no hold keeps it.\n`
    );
  for (const binding of retained?.bindings ?? []) {
    const note = admittedStartNote(binding.disposition);
    if (note) process.stderr.write(`${note}\n`);
  }
  await writeJsonLine(retained && { ...retained, holds });
}

/**
 * Admission checks what it can before a slot is taken, but the checkout is prepared
 * when the run starts, in its own process. Say so, so an admitted receipt is not read
 * as a run that is ready and cannot fail before its first node.
 */
function admittedStartNote(disposition: StartBindingInspection['disposition']): string | null {
  const why =
    'its checkout is prepared when it starts, and that can still fail before its first node, for example on a base branch the remote does not have';
  if (disposition?.status === 'admitted')
    return `Run ${disposition.runId} is admitted; ${why}. Watch it with \`archon workflow get ${disposition.runId}\`.`;
  if (disposition?.status === 'queued')
    return `Request ${disposition.requestId} is queued; when it starts, ${why}. Watch it with \`archon trigger inspect ${disposition.requestId}\`.`;
  return null;
}

/** Run `drain` on each host the receipt's bindings name, failing for this receipt's failures. */
export async function drainReceipt(
  host: WorkflowHost,
  receiptId: string,
  drain: (hostId: string) => Promise<void>
): Promise<void> {
  try {
    const retained = await host.deps.store.getStartReceipt(receiptId);
    // A receipt whose bindings do not read has no host to drain; `awaitOthersPreparation` fails it.
    if (!retained || (retained.bindings.length === 0 && retained.damagedBindings.length === 0))
      throw new Error('The retained receipt has no binding host.');
    const hostIds = retained.bindings.map(binding => {
      if (!binding.hostId) throw new Error('The retained binding has no execution host.');
      return binding.hostId;
    });
    for (const hostId of new Set(hostIds)) await drain(hostId);
  } catch (error) {
    if (!(error instanceof ResourceStartDrainError)) {
      throw new Error(
        `Receipt ${receiptId} is retained, but its host drain failed. Inspect that receipt before recovery.\n  The cause: ${drainFailureReasons([error])}`,
        { cause: error }
      );
    }
    // Other pending work on the host can fail in the same drain; only this receipt's
    // failures are this command's failure.
    const others = error.failures.filter(failure => failure.receiptId !== receiptId);
    const own = error.failures.filter(failure => !others.includes(failure));
    if (own.length > 0) {
      const offers = retryOffers(
        receiptId,
        (await host.deps.store.getStartReceipt(receiptId))?.bindings ?? []
      );
      const what = own.every(failure => failure.refused === true)
        ? 'its start was refused'
        : 'its host drain failed';
      // The cause comes last, so nothing is appended to text that may end in its own period.
      throw new Error(
        `Receipt ${receiptId} is retained, but ${what}. Inspect that receipt before recovery.${offers.map(offer => ` ${offer}`).join('')}\n  The cause: ${drainFailureReasons(own.map(failure => failure.error))}`,
        { cause: error }
      );
    }
    process.stderr.write(
      `Warning: ${String(others.length)} other or unattributed start operation(s) on this host failed while draining receipt ${receiptId}: ${drainFailureReasons(others.map(failure => failure.error))}\n`
    );
  }
}

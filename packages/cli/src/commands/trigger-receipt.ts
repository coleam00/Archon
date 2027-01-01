/**
 * What `trigger fire` does once its receipt is accepted: draining the hosts its bindings name,
 * waiting on another process's preparation, and answering from where the start stands.
 */
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { ResourceStartDrainError } from '@archon/core/workflows/resource-start-drain-error';
import { type CurrentStart, currentStart, isDeadRun } from '@archon/core/workflows/start-state';
import type { Refusal } from '@archon/core/operations/operation';
import { drainFailureReasons } from '@archon/core/operations/queued-start-drain';
import type {
  HeldStart,
  StartBindingInspection,
  StartReceiptInspection,
} from '@archon/workflows/resource-start-store';
import { FAILED_RUN_EVENT_TYPES, readFailedResume } from '@archon/workflows/failed-run-resume';
import {
  failedRunAdvice,
  restartCancelledText,
  unknownOutcomeAdvice,
} from '@archon/workflows/run-failed-text';
import { runFailureReason } from '@archon/workflows/run-failure-reason';
import { restartFrom } from '@archon/workflows/schemas/restart-from';
import { isOutcomeUnknownRun } from '@archon/workflows/unknown-outcome';
import {
  refusedBindingRetryable,
  retryOrRouteLine,
} from '@archon/workflows/schemas/binding-refusal';
import { describeHolds, type Hold } from '@archon/workflows/schemas/hold';
import {
  cancelledByNodeLabel,
  readCancelledByNode,
} from '@archon/workflows/schemas/run-terminal-reason';
import { pendingScheduledResume } from '@archon/workflows/schemas/run-wait';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { recordedStart } from '@archon/workflows/recorded-starts';
import {
  inspectStartCommand,
  recoverPreparationCommand,
  replacedStartText,
  startSubject,
  startText,
  type StartName,
} from '@archon/workflows/start-commands';
import { drainCommand } from '@archon/workflows/trigger-commands';
import { refused } from '../utils/print-refusal';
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
 * drain leaves it alone. Wait for that preparation to end, so `answerFire` reports its outcome.
 * A binding that does not read is never prepared, so the fire fails naming it.
 */
export async function awaitOthersPreparation(
  host: WorkflowHost,
  receiptId: string,
  wait: PreparationWait
): Promise<void> {
  const deadline = Date.now() + wait.timeoutMs;
  for (;;) {
    const retained = await host.deps.store.getStartReceipt(receiptId);
    assertBindingsRead(receiptId, retained);
    const preparing = (retained?.bindings ?? []).filter(binding => binding.status === 'preparing');
    if (preparing.length === 0) return;
    if (Date.now() >= deadline) {
      for (const binding of preparing)
        process.stderr.write(
          `Another process (preparation owner ${binding.ownerId}) is still preparing ${startText(binding)}. If that process has stopped, run ${recoverPreparationCommand(binding, String(binding.ownerId))}, then drain the host.\n`
        );
      return;
    }
    await Bun.sleep(wait.intervalMs);
  }
}

function assertBindingsRead(receiptId: string, retained: StartReceiptInspection | null): void {
  const damaged = retained?.damagedBindings ?? [];
  if (damaged.length === 0) return;
  const unread = damaged.map(({ startId, bindingId }) => {
    const start = { startId, receiptId, bindingId };
    return `${startSubject(start)} is recorded, but it does not read. Inspect it before recovery: ${inspectStartCommand(start)}.`;
  });
  throw new Error(
    `${unread.join('\n')}\n  The cause: ${damaged.map(entry => entry.error).join('; ')}`
  );
}

/** A run as `trigger fire` and `start inspect` print it beside its start; null when it is gone. */
export function inspectedRun(run: WorkflowRun | null) {
  return run
    ? {
        id: run.id,
        status: run.status,
        error: typeof run.metadata.error === 'string' ? run.metadata.error : null,
        inspectCommand: `archon workflow get ${run.id}`,
      }
    : null;
}

/**
 * What a fire answers, a first one and a repeat of its delivery alike: from where its start stands
 * now, a retry or a restart of it included (`currentStart`). A start that is under way, did its
 * work or was skipped on purpose prints its newest receipt, with the holds that keep it and its
 * run. Any other is refused or throws, with what happened and what to do, so no caller takes it
 * for started.
 */
export async function answerFire(host: WorkflowHost, receiptId: string): Promise<void> {
  const { store } = host.deps;
  const fired = await store.getStartReceipt(receiptId);
  // A fire records one binding; one that does not read failed `awaitOthersPreparation`.
  const [binding] = fired?.bindings ?? [];
  if (!fired || !binding) throw new Error(`Receipt ${receiptId} has no binding to answer for.`);
  const start = await currentStart(store, receiptId, binding.bindingId);
  const bindings = start.receipt?.bindings ?? [];
  const holds = receiptHolds(await store.listHeldStarts(), start.receiptId, bindings);
  const answer = await answerOf(store, start, holds.length > 0, fired.deliveryId);
  if ('failure' in answer) throw new Error(answer.failure.join('\n  '));
  if ('refusal' in answer) throw refused('trigger fire', answer.refusal);
  const notes = [
    ...(start.receiptId === receiptId
      ? []
      : [
          `${startSubject(binding)} was recorded first; it went on as ${startText(recordedStart(start.receipt, start.receiptId, start.bindingId))}.`,
        ]),
    ...(holds.length === 0
      ? []
      : [`This start is held by ${describeHolds(holds)}; it waits until no hold keeps it.`]),
    ...(answer.note === undefined ? [] : [answer.note]),
  ];
  for (const note of notes) process.stderr.write(`${note}\n`);
  const run = inspectedRun(start.run);
  await writeJsonLine({
    ...start.receipt,
    bindings: bindings.map(printed => ({ ...printed, run })),
    holds,
  });
}

/**
 * A success and what to say of it, or the lines of a failure: what happened, what to do, why. A
 * start Archon decided not to run is refused; one that did not go well is a failure.
 */
type FireAnswer = { note?: string } | { failure: string[] } | { refusal: FireRefusal };

interface FireRefusal extends Refusal {
  code: 'refused' | 'withdrawn' | 'replaced' | 'unmatched';
  startId: string | null;
  receiptId: string;
}

async function answerOf(
  store: WorkflowHost['deps']['store'],
  start: CurrentStart,
  held: boolean,
  deliveryId: string | null
): Promise<FireAnswer> {
  const { receiptId, bindingId, receipt, state, run } = start;
  const binding = receipt?.bindings.find(candidate => candidate.bindingId === bindingId);
  const startId = binding?.startId ?? null;
  const name = startSubject({ startId, receiptId });
  const refuse = (code: FireRefusal['code'], lines: string[]): FireAnswer => ({
    refusal: { code, message: lines.join('\n  '), startId, receiptId },
  });
  switch (state.status) {
    case 'pending':
      if (state.problem === null || state.preparing || held) return {};
      return {
        failure: [
          `${name} is recorded, but it did not begin. Do not start it again.`,
          `try it now: ${drainCommand(binding?.hostId ?? '<host>')}`,
          cause(state.problem),
        ],
      };
    case 'queued':
      return {
        note: `Start ${state.requestId} is queued; when it starts, ${CHECKOUT_NOTE}. Watch it with \`${inspectStartCommand({ startId: state.requestId })}\`.`,
      };
    case 'admitted':
      if (run === null)
        return { note: `Run ${state.runId} was deleted, so how it ended is not known.` };
      if (!isDeadRun(run)) return { note: runNote(run) };
      return {
        failure: [
          `Run ${run.id} ${run.status === 'cancelled' ? 'was cancelled' : 'failed'}, so nothing does its work now.`,
          ...(await deadRunLines(store, run, deliveryId)),
        ],
      };
    case 'skipped':
      return { note: 'This start was skipped, as its binding asks (overlap: skip); nothing runs.' };
    case 'refused':
      return refuse('refused', [
        `${name} was refused, so nothing runs.`,
        retryOrRouteLine(
          { startId, receiptId, bindingId },
          state.refused.refusal,
          binding !== undefined && refusedBindingRetryable(binding)
        ),
        ...repeatLines(deliveryId),
        cause(state.refused.reason),
      ]);
    case 'withdrawn':
      return refuse('withdrawn', [
        `${name} was withdrawn, so nothing runs.`,
        'if the work is wanted after all, fire it with a new delivery id',
      ]);
    case 'replaced':
      return refuse('replaced', [
        `${name} ${replacedStartText(state.by)}.`,
        `show what replaced it: archon workflow get ${state.by}`,
        'if the work is wanted after all, fire it with a new delivery id',
      ]);
    case 'unmatched':
      return refuse('unmatched', [
        `Receipt ${receiptId} is retained, but it starts nothing.`,
        cause(state.reason),
      ]);
    case 'unreadable':
      return {
        failure: [
          `Where ${startText({ startId, receiptId })} stands cannot be read.`,
          cause(state.error),
        ],
      };
  }
}

const cause = (why: string | null): string => `The cause: ${why ?? 'no reason was recorded'}`;

/** What starts dead run `run` again, and why it failed, as attention says both for a failed run. */
async function deadRunLines(
  store: WorkflowHost['deps']['store'],
  run: WorkflowRun,
  deliveryId: string | null
): Promise<string[]> {
  const about = [`show the run: archon workflow get ${run.id}`, ...repeatLines(deliveryId)];
  const restart = restartFrom(run);
  if (run.status === 'cancelled') return [restartCancelledText(run.id, restart), ...about];
  const events =
    (await store.listEventsForRuns([run.id], FAILED_RUN_EVENT_TYPES)).get(run.id) ?? [];
  const resume = await readFailedResume(store, run, events);
  const advice = isOutcomeUnknownRun(run)
    ? unknownOutcomeAdvice(run.id, resume)
    : failedRunAdvice(run.id, resume, restart, []);
  return [...advice, ...about, cause(runFailureReason(run, events)[0] ?? null)];
}

/** Why firing a failed start's delivery again is no way on; nothing for a fire without an id. */
const repeatLines = (deliveryId: string | null): string[] =>
  deliveryId === null
    ? []
    : [
        `a repeat of delivery id '${deliveryId}' answers for this same start and starts nothing; to start a corrected trigger file, fire it with a new delivery id`,
      ];

/**
 * Admission checks what it can before a slot is taken, but the checkout is prepared
 * when the run starts, in its own process. Say so, so an admitted receipt is not read
 * as a run that is ready and cannot fail before its first node.
 */
const CHECKOUT_NOTE =
  'its checkout is prepared when it starts, and that can still fail before its first node, for example on a base branch the remote does not have';

/** Where the run of a start that is under way or did its work stands. */
function runNote(run: WorkflowRun): string {
  const inspect = `Inspect it with \`archon workflow get ${run.id}\`.`;
  if (run.status === 'pending') return `Run ${run.id} is admitted; ${CHECKOUT_NOTE}. ${inspect}`;
  const byNode = run.status === 'cancelled' ? readCancelledByNode(run.metadata) : undefined;
  if (byNode) return `Run ${run.id}: ${cancelledByNodeLabel(byNode)}`;
  const resume = pendingScheduledResume(run);
  if (resume) return `Run ${run.id} failed and resumes by itself at ${resume.resumeAt}. ${inspect}`;
  return `Run ${run.id} is ${run.status}. ${inspect}`;
}

/**
 * Run `drain` on each host the receipt's bindings name, failing for this receipt's faults. A
 * refusal of its start is no fault: the binding records it, and `answerFire` reports it from there.
 */
export async function drainReceipt(
  host: WorkflowHost,
  receiptId: string,
  drain: (hostId: string) => Promise<void>
): Promise<void> {
  let recorded: StartName = { startId: null, receiptId };
  try {
    const retained = await host.deps.store.getStartReceipt(receiptId);
    // A receipt whose bindings do not read has no host to drain; `awaitOthersPreparation` fails it.
    if (!retained || (retained.bindings.length === 0 && retained.damagedBindings.length === 0))
      throw new Error('The retained receipt has no binding host.');
    const [fired] = [...retained.bindings, ...retained.damagedBindings];
    recorded = { startId: fired?.startId ?? null, receiptId };
    const hostIds = retained.bindings.map(binding => {
      if (!binding.hostId) throw new Error('The retained binding has no execution host.');
      return binding.hostId;
    });
    for (const hostId of new Set(hostIds)) await drain(hostId);
  } catch (error) {
    if (!(error instanceof ResourceStartDrainError)) {
      throw new Error(
        `${startSubject(recorded)} is recorded, but its host drain failed. Inspect it before recovery: ${inspectStartCommand(recorded)}.\n  The cause: ${drainFailureReasons([error])}`,
        { cause: error }
      );
    }
    // Other pending work on the host can fail in the same drain; only this receipt's
    // failures are this command's failure.
    const others = error.failures.filter(failure => failure.receiptId !== receiptId);
    const faults = error.failures.filter(
      failure => failure.receiptId === receiptId && failure.refused !== true
    );
    if (faults.length > 0)
      // The cause comes last, so nothing is appended to text that may end in its own period.
      throw new Error(
        `${startSubject(recorded)} is recorded, but its host drain failed. Inspect it before recovery: ${inspectStartCommand(recorded)}.\n  The cause: ${drainFailureReasons(faults.map(failure => failure.error))}`,
        { cause: error }
      );
    if (others.length === 0) return;
    process.stderr.write(
      `Warning: ${String(others.length)} other or unattributed start operation(s) on this host failed while draining for ${startText(recorded)}: ${drainFailureReasons(others.map(failure => failure.error))}\n`
    );
  }
}

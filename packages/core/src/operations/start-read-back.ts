/**
 * A start an operation wrote, read back from its receipt once the surface started it: where
 * each binding stands, and why it was refused when it was. `runStart`, `itemOrder`,
 * `runRestart`, `startRetry` and an ask's settlement answer from it.
 */
import { z } from 'zod';
import { refusedBindingRetryable } from '@archon/workflows/schemas/binding-refusal';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type { StartStanding } from '@archon/workflows/schemas/start-acceptance';
import { startIdSchema } from '@archon/workflows/schemas/start-id';
import { inspectStartCommand, startSubject } from '@archon/workflows/start-commands';
import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { RecordedHostsStore } from '../workflows/trigger-host';
import { refusedStart, startStateOf, type RefusedStart } from '../workflows/start-state';
import type { AttentionStart } from './attention-operations';
import type { DeclaredRefusal, Refusal } from './operation';
import {
  startRetrier,
  startRetrierSchema,
  startRetrierText,
  type StartRetrier,
  type StartRetrierDeps,
  type UnpreparedStart,
} from './start-retrier';

/** Where each readable binding of a start stands, as its receipt reads now. */
function startBindingsOf(inspected: StartReceiptInspection): AttentionStart['bindings'] {
  return inspected.bindings.map(binding => ({
    startId: binding.startId,
    bindingId: binding.bindingId,
    hostId: binding.hostId,
    workflow: binding.intent?.launch.workflowName ?? null,
    status: binding.status,
    error: binding.error,
    retry: binding.retry,
    retryable: refusedBindingRetryable(binding),
    refusal: binding.refusal ?? null,
    disposition: binding.disposition,
    withdrawn: binding.withdrawn,
    replacedBy: binding.replaced?.by ?? null,
  }));
}

/** The id of a receipt's one start, one that does not read included. */
function onlyStartId({ bindings, damagedBindings }: StartReceiptInspection): string | null {
  return [...bindings, ...damagedBindings][0]?.startId ?? null;
}

/** Why the bindings of a start that do not read do not, or undefined when each reads. */
function unreadBindings({ damagedBindings }: StartReceiptInspection): string | undefined {
  return damagedBindings.length === 0
    ? undefined
    : damagedBindings.map(({ error }) => error).join('; ');
}

/** The binding that waits because a fault stopped its preparation. */
function stoppedPreparation(inspected: StartReceiptInspection): UnpreparedStart | undefined {
  for (const { bindingId, hostId } of inspected.bindings) {
    const state = startStateOf(inspected, bindingId);
    if (state.status !== 'pending' || state.preparing || hostId === null) continue;
    const { problem: error, retry } = state;
    if (error !== null) return { receiptId: inspected.id, bindingId, hostId, error, retry };
  }
  return undefined;
}

/**
 * Each start a settlement or a hand-off retry wrote, read back once it returned: a refused one
 * too, so its bindings say whether a retry applies. One that does not read says so (`unread`)
 * and leaves the others reported.
 */
export async function startsOf(
  getStartReceipt: IWorkflowStore['getStartReceipt'],
  receipts: readonly SourceReceiptAcceptance[]
): Promise<AttentionStart[]> {
  return Promise.all(
    receipts.map(async (accepted): Promise<AttentionStart> => {
      const start = {
        receiptId: accepted.receipt.id,
        outcome: accepted.outcome,
        ...(accepted.reason === undefined ? {} : { reason: accepted.reason }),
      };
      try {
        const inspected = await getStartReceipt(accepted.receipt.id);
        if (inspected === null) return { ...start, bindings: [], unread: 'the receipt is gone' };
        const unread = unreadBindings(inspected);
        return {
          ...start,
          bindings: startBindingsOf(inspected),
          ...(unread === undefined ? {} : { unread }),
        };
      } catch (error) {
        return { ...start, bindings: [], unread: (error as Error).message };
      }
    })
  );
}

/** Where a start of one binding stands, from its receipt as it reads now. */
export function startStandingOf(inspected: StartReceiptInspection | null): StartStanding {
  const [binding] = inspected?.bindings ?? [];
  const state = binding && startStateOf(inspected, binding.bindingId);
  const startId = binding?.startId ?? null;
  if (state?.status === 'admitted') return { startId, status: 'admitted', runId: state.runId };
  if (state?.status === 'queued') return { startId, status: 'queued', runId: state.requestId };
  return { startId, status: 'pending', runId: null };
}

/** Not a refused start: starting it again would make a second one beside the repaired one. */
export const startUnreadableRefusalSchema = z.object({
  code: z.literal('start_unreadable'),
  message: z.string(),
  startId: startIdSchema,
  receiptId: z.string(),
});

/** Not a refused start either: it is recorded, and a second one would start beside it. */
const startNotPreparedRefusalSchema = z.object({
  code: z.literal('start_not_prepared'),
  message: z.string(),
  startId: startIdSchema,
  receiptId: z.string(),
  /** The fault that stopped the preparation, as the start stores it. */
  reason: z.string(),
  retry: startRetrierSchema,
});

/** The refusals of a start that is recorded and did not begin: every operation that writes one has them. */
export const notBegunRefusalSchemas = [
  startUnreadableRefusalSchema,
  startNotPreparedRefusalSchema,
] as const;
type NotBegunRefusal = z.infer<(typeof notBegunRefusalSchemas)[number]>;

type StartUnreadableRefusal = z.infer<typeof startUnreadableRefusalSchema>;

export const startUnreadableRefusals = {
  start_unreadable: {
    kind: 'conflict',
    meaning:
      'The start is recorded, but it cannot be read, so nothing runs it until it is repaired. startId names it; do not start it again.',
  },
} as const satisfies Record<StartUnreadableRefusal['code'], DeclaredRefusal>;

export const notBegunRefusals = {
  ...startUnreadableRefusals,
  start_not_prepared: {
    kind: 'conflict',
    meaning:
      'The start is recorded, but a fault stopped its preparation, so it did not begin. It waits and can be tried again; do not start it again. reason gives the fault, and retry says who tries it again, the command that does, and with notBefore the time before which nobody does.',
  },
} as const satisfies Record<NotBegunRefusal['code'], DeclaredRefusal>;

/** Whether `refusal` is of a start that is recorded and may still run, unlike a refused one. */
export function isNotBegunRefusal(refusal: Refusal): boolean {
  return Object.hasOwn(notBegunRefusals, refusal.code);
}

/** For an operation that answers `refused` when the start it wrote is refused. */
export const startRefusedRefusals = {
  refused: {
    kind: 'conflict',
    meaning:
      'The start was recorded, but preparation or admission did not accept it, so it does not run. reason gives the cause; fix it, then do what the message says.',
  },
} as const satisfies Record<'refused', DeclaredRefusal>;

type StartAnswer =
  | { notBegun: NotBegunRefusal }
  | {
      /** The id of the one start the receipt records. */
      startId: string | null;
      start: AttentionStart;
      inspected: StartReceiptInspection | null;
      refused?: RefusedStart;
    };

/**
 * What an operation answers its caller about the start it wrote (`readBack`). An answer that
 * neither refuses the start nor names its run leaves the caller owed the outcome, which is
 * recorded so attention lists a later refusal (`recordAnswerOwed`). It is recorded without
 * reading the start again: one refused since this read was still answered as waiting.
 */
export async function answerStart(
  deps: StartRetrierDeps,
  store: Pick<IWorkflowStore, 'getStartReceipt' | 'recordAnswerOwed'> & RecordedHostsStore,
  receiptId: string,
  written: Pick<SourceReceiptAcceptance, 'outcome'>
): Promise<StartAnswer> {
  const inspected = await store.getStartReceipt(receiptId);
  const answer = await readBack(inspected, receiptId, written, stopped =>
    startRetrier(deps, store, stopped)
  );
  const settled =
    inspected === null ||
    ('refused' in answer && answer.refused !== undefined) ||
    startStandingOf(inspected).status === 'admitted';
  if (!settled) await store.recordAnswerOwed(receiptId, true);
  return answer;
}

/**
 * The start as its receipt reads now (`inspected`, null when the receipt is gone), and why it
 * was refused when it was: at the hand-off (unmatched) or in preparation or admission
 * (rejected). A start with a binding that does not read, or one a fault stopped before it was
 * prepared, has only `notBegun`, so no caller can report it as waiting its turn.
 */
async function readBack(
  inspected: StartReceiptInspection | null,
  receiptId: string,
  written: Pick<SourceReceiptAcceptance, 'outcome'>,
  retrierOf: (start: UnpreparedStart) => Promise<StartRetrier>
): Promise<StartAnswer> {
  if (inspected === null)
    return {
      startId: null,
      start: { receiptId, outcome: written.outcome, bindings: [], unread: 'the receipt is gone' },
      inspected,
    };
  const startId = onlyStartId(inspected);
  const recorded = `${startSubject({ startId, receiptId })} is recorded`;
  const unread = unreadBindings(inspected);
  if (unread !== undefined)
    return {
      notBegun: {
        code: 'start_unreadable',
        message: `${recorded}, but it does not read, so nothing runs it. Repair it rather than start it again: its host's next drain then prepares it. The cause: ${unread}`,
        startId,
        receiptId,
      },
    };
  const stopped = stoppedPreparation(inspected);
  if (stopped !== undefined) {
    const retry = await retrierOf(stopped);
    return {
      notBegun: {
        code: 'start_not_prepared',
        // The cause comes last, so nothing is appended to text that may end in its own period.
        message: `${recorded}, but it did not begin. Do not start it again. ${startRetrierText(retry)} See where it stands: ${inspectStartCommand({ startId, receiptId })}. The cause: ${stopped.error}`,
        startId,
        receiptId,
        reason: stopped.error,
        retry,
      },
    };
  }
  const start = {
    receiptId,
    outcome: inspected.outcome,
    ...(inspected.reason === null ? {} : { reason: inspected.reason }),
    bindings: startBindingsOf(inspected),
  };
  const rejected = inspected.bindings.find(binding => binding.status === 'rejected');
  // Refused at the hand-off and withdrawn or replaced since, its receipt still reads unmatched.
  const ended = inspected.bindings.some(binding => binding.withdrawn || binding.replaced);
  if (rejected === undefined && (inspected.outcome === 'matched' || ended))
    return { startId, start, inspected };
  return { startId, start, inspected, refused: refusedStart(inspected, rejected) };
}

/**
 * A start an operation wrote, read back from its receipt once the surface started it: where
 * each binding stands, and why it was refused when it was. `runStart`, `itemOrder`,
 * `runRestart`, `trigger retry` and an ask's settlement answer from it.
 */
import { z } from 'zod';
import { bindingRefusalText, refusalFixLines } from '@archon/workflows/attention-text';
import {
  refusedBindingRetryable,
  type BindingRefusal,
} from '@archon/workflows/schemas/binding-refusal';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type { StartStanding } from '@archon/workflows/schemas/start-acceptance';
import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import type { IWorkflowStore } from '@archon/workflows/store';
import { isPreparationStageFailure } from '../workflows/preparation-refusal';
import type { AttentionStart } from './attention-operations';

/** Where each readable binding of a start stands, as its receipt reads now. */
function startBindingsOf(inspected: StartReceiptInspection): AttentionStart['bindings'] {
  return inspected.bindings.map(binding => ({
    bindingId: binding.bindingId,
    hostId: binding.hostId,
    workflow: binding.intent?.launch.workflowName ?? null,
    status: binding.status,
    error: binding.error,
    retryable: refusedBindingRetryable(binding),
    refusal: binding.refusal ?? null,
    disposition: binding.disposition,
    withdrawn: binding.withdrawn,
  }));
}

/** Why the bindings of a start that do not read do not, or undefined when each reads. */
function unreadBindings({ damagedBindings }: StartReceiptInspection): string | undefined {
  return damagedBindings.length === 0
    ? undefined
    : damagedBindings.map(({ error }) => error).join('; ');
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
  const disposition = inspected?.bindings[0]?.disposition ?? null;
  if (disposition?.status === 'admitted') return { status: 'admitted', runId: disposition.runId };
  if (disposition?.status === 'queued') return { status: 'queued', runId: disposition.requestId };
  return { status: 'pending', runId: null };
}

/** Why a written start was refused: its recorded refusal, in words and as data. */
export interface RefusedStart {
  reason: string;
  refusal?: BindingRefusal;
}

/**
 * The start was written, and a binding of its receipt does not read, so nothing runs it until
 * that binding is repaired; `receiptId` is the start's. It is not refused: starting it again
 * would make a second start beside the repaired one.
 */
export const startUnreadableRefusalSchema = z.object({
  code: z.literal('start_unreadable'),
  message: z.string(),
  receiptId: z.string(),
});
type StartUnreadableRefusal = z.infer<typeof startUnreadableRefusalSchema>;

type StartAnswer =
  | { unreadable: StartUnreadableRefusal }
  | { start: AttentionStart; inspected: StartReceiptInspection | null; refused?: RefusedStart };

/**
 * What an operation answers its caller about the start it wrote (`readBack`). An answer that
 * neither refuses the start nor names its run leaves the caller owed the outcome, which is
 * recorded so attention lists a later refusal (`recordAnswerOwed`). It is recorded without
 * reading the start again: one refused since this read was still answered as waiting.
 */
export async function answerStart(
  store: Pick<IWorkflowStore, 'getStartReceipt' | 'recordAnswerOwed'>,
  receiptId: string,
  written: Pick<SourceReceiptAcceptance, 'outcome'>
): Promise<StartAnswer> {
  const inspected = await store.getStartReceipt(receiptId);
  const answer = readBack(inspected, receiptId, written);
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
 * (rejected). A start with a binding that does not read has only `unreadable`, so no caller can
 * report it as waiting.
 */
function readBack(
  inspected: StartReceiptInspection | null,
  receiptId: string,
  written: Pick<SourceReceiptAcceptance, 'outcome'>
): StartAnswer {
  if (inspected === null)
    return {
      start: { receiptId, outcome: written.outcome, bindings: [], unread: 'the receipt is gone' },
      inspected,
    };
  const unread = unreadBindings(inspected);
  if (unread !== undefined)
    return {
      unreadable: {
        code: 'start_unreadable',
        message: `The start is recorded as receipt ${receiptId}, but it does not read, so nothing runs it. Repair it rather than start it again: its host's next drain then prepares it. The cause: ${unread}`,
        receiptId,
      },
    };
  const start = {
    receiptId,
    outcome: inspected.outcome,
    ...(inspected.reason === null ? {} : { reason: inspected.reason }),
    bindings: startBindingsOf(inspected),
  };
  const rejected = inspected.bindings.find(binding => binding.status === 'rejected');
  if (rejected === undefined && inspected.outcome === 'matched') return { start, inspected };
  const { refusal, error = null } = rejected ?? {};
  // The detail a refusal at the hand-off stored, such as the branch a checkout is on; a
  // refusal in preparation stores only the stage there, and the typed refusal says it with
  // what failed (`problem`).
  const detail = error === null || isPreparationStageFailure(error) ? undefined : error;
  const reason =
    refusal === undefined
      ? (detail ?? inspected.reason ?? 'no reason was recorded')
      : [
          detail === undefined
            ? bindingRefusalText(refusal)
            : `${bindingRefusalText(refusal)} (${detail})`,
          ...refusalFixLines(refusal),
        ].join('; ');
  return { start, inspected, refused: { reason, ...(refusal === undefined ? {} : { refusal }) } };
}

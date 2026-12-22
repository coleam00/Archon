/**
 * A start an operation wrote, read back from its receipt once the surface started it: where
 * each binding stands, and why it was refused when it was. `trigger retry`, `runRestart`,
 * `runStart` and `itemOrder` answer from it.
 */
import { bindingRefusalText, refusalFixLines } from '@archon/workflows/attention-text';
import type { BindingRefusal } from '@archon/workflows/schemas/binding-refusal';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import { isPreparationStageFailure } from '../workflows/preparation-refusal';
import { startBindingsOf, type AttentionStart } from './attention-operations';

/**
 * Where a start of one binding stands: `pending` while no drain of its host has prepared it.
 * `runId` is the run it admitted or queued, else null.
 */
export const startStandingSchema = z.object({
  status: z.enum(['admitted', 'queued', 'pending']),
  runId: z.string().nullable(),
});

export function startStandingOf(
  inspected: StartReceiptInspection | null
): z.infer<typeof startStandingSchema> {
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
 * The start as its receipt reads now (`inspected`, null when the receipt is gone), and why it
 * was refused when it was: at the hand-off (unmatched) or in preparation or admission
 * (rejected).
 */
export async function readStartBack(
  getStartReceipt: IWorkflowStore['getStartReceipt'],
  receiptId: string,
  written: SourceReceiptAcceptance
): Promise<{
  start: AttentionStart;
  inspected: StartReceiptInspection | null;
  refused?: RefusedStart;
}> {
  const inspected = await getStartReceipt(receiptId);
  if (inspected === null)
    return {
      start: { receiptId, outcome: written.outcome, bindings: [], unread: 'the receipt is gone' },
      inspected,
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

/**
 * A start an operation wrote, read back from its receipt once the surface started it: where
 * each binding stands, and why it was refused when it was. `trigger retry` and `runRestart`
 * both answer from it.
 */
import { z } from 'zod';
import { bindingRefusalText, refusalFixLines } from '@archon/workflows/attention-text';
import type { BindingRefusal } from '@archon/workflows/schemas/binding-refusal';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import type { IWorkflowStore } from '@archon/workflows/store';
import { isPreparationStageFailure } from '../workflows/preparation-refusal';
import { startBindingsOf, unreadBindings, type AttentionStart } from './attention-operations';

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

/**
 * The start as its receipt reads now (`inspected`, null when the receipt is gone), and why it
 * was refused when it was: at the hand-off (unmatched) or in preparation or admission
 * (rejected). A start with a binding that does not read has only `unreadable`, so no caller can
 * report it as waiting.
 */
export async function readStartBack(
  getStartReceipt: IWorkflowStore['getStartReceipt'],
  receiptId: string,
  written: SourceReceiptAcceptance
): Promise<
  | { unreadable: StartUnreadableRefusal }
  | { start: AttentionStart; inspected: StartReceiptInspection | null; refused?: RefusedStart }
> {
  const inspected = await getStartReceipt(receiptId);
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

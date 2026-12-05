/**
 * Follow-up outcome for a resolved `ask:<id>` item (`reason: 'answered'`): whether the
 * answer settled its set and started a follow-up workflow, left a pending receipt, or
 * started nothing and why.
 */
import { z } from 'zod';
import { createLogger } from '@archon/paths';
import { isAttentionDegraded } from './schemas/attention-degraded';
import { asksSettledDataSchema, type StoredItemAsk } from './schemas/item-ask';
import type { StartReceiptInspection } from './resource-start-store';
import type { IWorkflowStore } from './store';

function getLog(): ReturnType<typeof createLogger> {
  return createLogger('workflow.attention_watch');
}

export const attentionResolvedFollowUpSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('started'),
    runs: z.array(z.object({ runId: z.string(), workflow: z.string() })),
  }),
  z.object({
    status: z.literal('pending'),
    receiptIds: z.array(z.string()),
  }),
  z.object({
    status: z.literal('skipped'),
    reason: z.enum([
      'no_matching_binding',
      'waiting_for_other_asks',
      'start_refused',
      'no_continuation',
    ]),
    details: z.array(z.string()).optional(),
  }),
]);
export type AttentionResolvedFollowUp = z.infer<typeof attentionResolvedFollowUpSchema>;

export type FollowUpStore = Partial<
  Pick<IWorkflowStore, 'getStartReceipt' | 'listOpenItemAsks' | 'listEventsForRuns'>
>;

function collectBindingOutcome(
  binding: StartReceiptInspection['bindings'][number],
  receiptReason: string | null,
  runs: Array<{ runId: string; workflow: string }>,
  refusedDetails: string[]
): boolean {
  if (binding.disposition?.status === 'admitted') {
    runs.push({
      runId: binding.disposition.runId,
      workflow: binding.intent?.launch.workflowName ?? '',
    });
    return false;
  }
  if (
    binding.status === 'pending' ||
    binding.status === 'preparing' ||
    binding.disposition?.status === 'queued'
  ) {
    return true;
  }
  if (
    binding.status === 'failed' ||
    binding.status === 'rejected' ||
    binding.disposition?.status === 'skipped'
  ) {
    refusedDetails.push(binding.error ?? receiptReason ?? binding.status);
  }
  return false;
}

function inspectReceiptBindings(
  receipt: StartReceiptInspection,
  runs: Array<{ runId: string; workflow: string }>,
  refusedDetails: string[]
): boolean {
  let receiptPending = false;
  for (const binding of receipt.bindings) {
    if (collectBindingOutcome(binding, receipt.reason, runs, refusedDetails)) {
      receiptPending = true;
    }
  }
  if (receipt.bindings.length === 0 && receipt.outcome !== 'matched' && receipt.reason !== null)
    refusedDetails.push(receipt.reason);
  return receiptPending;
}

function inspectStartReceipts(
  receipts: readonly (StartReceiptInspection | null)[],
  recordedRefusals: readonly string[]
): AttentionResolvedFollowUp {
  const runs: Array<{ runId: string; workflow: string }> = [];
  const pendingReceiptIds: string[] = [];
  const refusedDetails = [...recordedRefusals];

  for (const receipt of receipts) {
    if (receipt !== null && inspectReceiptBindings(receipt, runs, refusedDetails)) {
      pendingReceiptIds.push(receipt.id);
    }
  }

  if (runs.length > 0) return { status: 'started', runs };
  if (pendingReceiptIds.length > 0) return { status: 'pending', receiptIds: pendingReceiptIds };
  if (refusedDetails.length > 0)
    return { status: 'skipped', reason: 'start_refused', details: refusedDetails };
  return { status: 'skipped', reason: 'no_matching_binding' };
}

export type FollowUpReadResult = {
  followUp?: AttentionResolvedFollowUp;
  degraded: boolean;
};

/**
 * Compute what became of answering `ask` once it closed: whether other asks in the same
 * set remain open, or what `asks_settled` and its receipts started. Keeps missing optional
 * store methods distinct from thrown reads (`degraded: true`).
 */
export async function computeAskAnsweredFollowUp(
  store: FollowUpStore,
  ask: StoredItemAsk
): Promise<FollowUpReadResult> {
  try {
    if (store.listOpenItemAsks !== undefined) {
      const openAsks = await store.listOpenItemAsks();
      const hasOtherOpen = openAsks.some(
        candidate =>
          !isAttentionDegraded(candidate) &&
          candidate.runId === ask.runId &&
          candidate.id !== ask.id
      );
      if (hasOtherOpen) {
        return {
          followUp: { status: 'skipped', reason: 'waiting_for_other_asks' },
          degraded: false,
        };
      }
    }
    if (store.listEventsForRuns === undefined) return { degraded: false };
    const events = (await store.listEventsForRuns([ask.runId], ['asks_settled'])).get(ask.runId);
    const settledEvent = events?.at(-1);
    if (settledEvent === undefined) return { degraded: false };
    const parsed = asksSettledDataSchema.safeParse(settledEvent.data);
    if (!parsed.success) return { degraded: false };
    const receiptIds = parsed.data.receiptIds ?? [];
    const refusedReasons = parsed.data.refusedReasons ?? [];
    if (receiptIds.length === 0) {
      return {
        followUp:
          refusedReasons.length > 0
            ? { status: 'skipped', reason: 'start_refused', details: refusedReasons }
            : { status: 'skipped', reason: 'no_matching_binding' },
        degraded: false,
      };
    }
    const { getStartReceipt } = store;
    if (getStartReceipt === undefined) {
      return { followUp: { status: 'pending', receiptIds }, degraded: false };
    }
    const receipts = await Promise.all(receiptIds.map(id => getStartReceipt(id)));
    return { followUp: inspectStartReceipts(receipts, refusedReasons), degraded: false };
  } catch (error) {
    getLog().warn(
      { err: error as Error, askId: ask.id, runId: ask.runId },
      'workflow.attention_watch_followup_read_failed'
    );
    return { degraded: true };
  }
}

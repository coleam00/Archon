import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parseProcessOwner } from '@archon/paths/process-owner';
import {
  preparedWorkflowLaunchSchema,
  resourceStartOverlapSchema,
  resourceStartRequestStatusSchema,
  startBindingInspectionSchema,
  sourceReceiptOutcomeSchema,
  resourceStartDispositionSchema,
  sourceReceiptInputSchema,
} from '../schemas/resource-start';
import { storedBindingRefusalSchema } from '../schemas/binding-refusal';
import { startOverridesSchema } from '../schemas/start-overrides';
import type { StartReceiptInspection } from '../resource-start-store';
import { startWithdrawalSchema } from '../store/start-withdrawal';

export const slotMembershipSchema = z.object({
  holders: z.array(
    z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('run'), id: z.string() }),
      z.object({ kind: z.literal('attempt'), id: z.string(), owner: z.unknown().optional() }),
    ])
  ),
  // Checkout membership survives giving back capacity while paused.
  admitted: z.array(z.string()).default([]),
});

export function hasReadableSlotMembership(raw: unknown, id: string): boolean {
  const admitted = slotMembershipSchema.pick({ admitted: true }).safeParse(raw);
  const holders = slotMembershipSchema.pick({ holders: true }).safeParse(raw);
  return (
    (admitted.success && admitted.data.admitted.includes(id)) ||
    (holders.success &&
      holders.data.holders.some(holder => holder.kind === 'run' && holder.id === id))
  );
}

/** `source` names the slot document in a malformed attempt owner's error. */
export const slotSchema = (source: string) =>
  slotMembershipSchema.extend({
    capacity: z.number().int().positive(),
    holders: slotMembershipSchema.shape.holders.transform(holders =>
      holders.map(holder =>
        holder.kind === 'attempt'
          ? { ...holder, owner: parseProcessOwner(holder.owner, source) }
          : holder
      )
    ),
    queue: z.array(z.string()),
  });
// The file store writes requests and receipts back from their parsed value, so both keep
// keys a newer binary added.
export const requestSchema = z.looseObject({
  id: z.string(),
  resource: z.string(),
  hostId: z.string(),
  overlap: resourceStartOverlapSchema,
  status: resourceStartRequestStatusSchema,
  blocker: resourceStartDispositionSchema.options[1].shape.blocker.nullable(),
  launch: preparedWorkflowLaunchSchema,
  position: z.number().int().nonnegative(),
});
export function queuedRequestSchema(id: string, slotPath: string) {
  return requestSchema.refine(
    row =>
      row.id === id &&
      row.launch.run.id === id &&
      row.status === 'queued' &&
      pathFor('slots', row.resource) === slotPath,
    { message: `Queued resource request '${id}' does not belong to resource slot '${slotPath}'` }
  );
}
export const requestEnvelopeSchema = requestSchema.pick({ resource: true, status: true }).extend({
  status: z.literal('admitted'),
  launch: z.unknown(),
});
/**
 * The overrides sit beside the intent, as the SQL store keeps them in their own column: the
 * intent is parsed strictly by an older binary sharing this directory, so a key it does not
 * know would make the whole receipt unreadable there. A binding-level key is dropped instead.
 */
export const bindingSchema = startBindingInspectionSchema.extend({
  requestIds: z.array(z.string()),
  startOverrides: startOverridesSchema.nullable().default(null),
  /**
   * Why it was refused, in preparation (`rejectedPreparationRefusal`) or before a start was
   * recorded (`evaluatedBindingRefusal`); an older binary drops it.
   */
  refusal: storedBindingRefusalSchema.optional(),
  /** When an operator withdrew it, unprepared or refused; an older binary drops it and reads `complete`. */
  withdrawnAt: z.string().optional(),
  /** Who did, beside `withdrawnAt`: a start an older binary withdrew names nobody. */
  withdrawal: startWithdrawalSchema.optional().catch(undefined),
});
export const receiptFieldsSchema = sourceReceiptInputSchema.strip();
export const receiptSchema = sourceReceiptInputSchema.loose().extend({
  sourceActor: sourceReceiptInputSchema.shape.sourceActor.unwrap().loose().nullable(),
  outcome: sourceReceiptOutcomeSchema,
  reason: z.string().nullable(),
  bindings: z.array(bindingSchema),
  createdAt: z.string(),
  /**
   * The id each start was recorded with, by binding id. On the receipt, not on its binding: an
   * older binary keeps a receipt key it does not know when it writes the document back, and drops
   * a binding's.
   */
  startIds: z.record(z.string(), z.string()).optional(),
});
/**
 * A stored receipt document as read: its own fields strictly, each binding only as far as its
 * id. `readReceiptDocument` decodes each binding on its own, as the SQL store reads each row.
 */
export const storedReceiptSchema = receiptSchema.extend({
  bindings: z.array(z.looseObject({ bindingId: z.string() })),
});
export type StoredReceipt = z.infer<typeof storedReceiptSchema>;
export interface ReceiptDocument {
  /**
   * The document to write back: readable bindings are the very objects in `receipt.bindings`,
   * so a change through them lands here; a damaged binding stays as stored, so writing a
   * sibling never drops it.
   */
  document: StoredReceipt;
  /** The receipt with only its readable bindings. */
  receipt: Receipt;
  damaged: StartReceiptInspection['damagedBindings'];
}
/** The id the start of `bindingId` was recorded with, or null for one an older binary recorded. */
export const recordedStartId = (
  { startIds }: Pick<StoredReceipt, 'startIds'>,
  bindingId: string
): string | null => startIds?.[bindingId] ?? null;
/** Read a receipt document; throws only when its own fields or a binding id do not read. */
export function readReceiptDocument(raw: unknown, path: string): ReceiptDocument {
  const document = storedReceiptSchema.parse(raw);
  const bindings: Binding[] = [];
  const damaged: StartReceiptInspection['damagedBindings'] = [];
  document.bindings.forEach((stored, index) => {
    const parsed = bindingSchema.safeParse(stored);
    if (parsed.success) {
      document.bindings[index] = parsed.data;
      bindings.push(parsed.data);
    } else
      damaged.push({
        bindingId: stored.bindingId,
        startId: recordedStartId(document, stored.bindingId),
        error: `Unreadable start binding '${stored.bindingId}' of receipt '${document.id}': ${z.prettifyError(parsed.error)}; repair or remove that binding in '${path}' under the store directory`,
      });
  });
  return { document, receipt: { ...document, bindings }, damaged };
}
export type Request = z.infer<typeof requestSchema>;
export const pathFor = (kind: string, key: string): string =>
  `resource/${kind}/${createHash('sha256').update(key).digest('hex')}.json`;
export const deliveryPathFor = (sourceInstanceId: string, deliveryId: string): string =>
  pathFor('deliveries', JSON.stringify([sourceInstanceId, deliveryId]));
export type Slot = z.infer<ReturnType<typeof slotSchema>>;
export type Receipt = z.infer<typeof receiptSchema>;
export type Binding = z.infer<typeof bindingSchema>;

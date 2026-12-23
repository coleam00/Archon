import {
  bindingSchema,
  deliveryPathFor,
  pathFor,
  readReceiptDocument,
  receiptFieldsSchema,
  receiptSchema,
  storedReceiptSchema,
  type Binding,
  type Receipt,
  type ReceiptDocument,
} from './admission-documents';
import { join } from 'node:path';
import { z } from 'zod';
import type { WorkflowRun } from '../schemas/workflow-run';
import {
  CLAIMABLE_START_BINDING_STATUSES,
  sourceReceiptAcceptanceSchema,
  startBindingInspectionSchema,
} from '../schemas/resource-start';
import {
  SourceReceiptDigestConflictError,
  compareCodeUnits,
  compareStartReceipts,
  preparedBindingStart,
  startWithdrawn,
  validateStartReceiptLimit,
  type DamagedStartReceipt,
  type IResourceStartStore,
  type StartBindingInspection,
} from '../resource-start-store';
import { rejectedPreparationRefusal } from '../schemas/binding-refusal';
import { readJson } from './commit';
import { FileStoreUnsupportedError } from './errors';
import { disposition, documentPaths, type AdmissionTransaction } from './admission-transaction';

export type AdmissionWrite = <T>(
  call: (tx: AdmissionTransaction, runs: Map<string, WorkflowRun>) => Promise<T>
) => Promise<T>;
export type AdmissionQuery = <T>(call: (tx: AdmissionTransaction) => Promise<T>) => Promise<T>;

/** The columns that select a binding for a host's pending list, read apart from its intent. */
const pendingOn = bindingSchema.pick({ hostId: true, status: true });
/** What taking a binding's queued request back to preparation reads of it. */
const queuedOn = bindingSchema.pick({ status: true, requestIds: true });

/**
 * The damaged bindings of `read` that `hostId`'s pending list reports: those its host and status
 * select, as the SQL store's columns still select a row whose intent does not read.
 */
function pendingDamage(read: ReceiptDocument, path: string, hostId: string): DamagedStartReceipt[] {
  return read.damaged.flatMap(({ bindingId, error }) => {
    const stored = pendingOn.safeParse(
      read.document.bindings.find(item => item.bindingId === bindingId)
    );
    return stored.success &&
      stored.data.hostId === hostId &&
      CLAIMABLE_START_BINDING_STATUSES.includes(stored.data.status)
      ? [{ document: path, receiptId: read.receipt.id, bindingId, error: new Error(error) }]
      : [];
  });
}

type ReceiptOperations = Pick<
  IResourceStartStore,
  | 'acceptStartReceipt'
  | 'completeHandOff'
  | 'hasStartReceiptForDelivery'
  | 'getStartReceipt'
  | 'listStartReceipts'
  | 'listPendingStartBindings'
  | 'claimStartBindingPreparation'
  | 'withdrawUnpreparedStart'
  | 'completeStartBindingPreparation'
  | 'failStartBindingPreparation'
  | 'resetStartBindingPreparation'
  | 'replaceStartBindingIntent'
  | 'returnQueuedStartToPreparation'
>;

/** The file admission store's source receipts and the start bindings each one records. */
export function createReceiptOperations(
  root: string,
  write: AdmissionWrite,
  query: AdmissionQuery
): ReceiptOperations {
  async function list<S extends z.ZodType>(kind: string, schema: S): Promise<z.output<S>[]> {
    const rows: z.output<S>[] = [];
    for (const path of await documentPaths(root, kind))
      rows.push(schema.parse(await readJson(join(root, path))));
    return rows;
  }
  /**
   * The receipt that retried each refused binding of `row`, by binding id: one whose
   * `retries` names it and which carries that binding. Only a refused binding can be retried,
   * so a receipt that refused none reads no other receipt.
   */
  async function retriedBy(row: Receipt): Promise<Map<string, string>> {
    const retried = new Map<string, string>();
    if (!row.bindings.some(item => item.status === 'rejected')) return retried;
    for (const retry of await list('receipts', storedReceiptSchema))
      if (retry.retries === row.id)
        for (const item of retry.bindings) retried.set(item.bindingId, retry.id);
    return retried;
  }
  async function inspectBinding(
    tx: AdmissionTransaction,
    item: z.infer<typeof bindingSchema>,
    retried: ReadonlyMap<string, string>,
    requestId: string | null = null
  ): Promise<StartBindingInspection> {
    // Rejoin the overrides the stored document keeps beside the intent (see `bindingSchema`).
    const { startOverrides, refusal, withdrawnAt, ...stored } = item;
    const inspection = startBindingInspectionSchema.parse({
      ...stored,
      intent: item.intent && startOverrides ? { ...item.intent, startOverrides } : item.intent,
    });
    const request = requestId ? await tx.request(requestId) : null;
    const requestStatus = request?.status ?? null;
    return {
      ...inspection,
      ...(refusal === undefined ? {} : { refusal }),
      requestStatus,
      withdrawn: startWithdrawn({ withdrawnAt, requestStatus }),
      disposition: request && request.status !== 'withdrawn' ? disposition(request) : null,
      retriedBy: retried.get(item.bindingId) ?? null,
    };
  }
  return {
    // A hand-off is owed only by a run on an item, which this store never holds.
    completeHandOff: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    acceptStartReceipt: input =>
      write(async tx => {
        sourceReceiptAcceptanceSchema.parse(input);
        if (
          input.receipt.itemKey !== undefined ||
          input.bindings.some(
            binding => binding.itemKey !== undefined || binding.wake !== undefined
          )
        )
          throw new FileStoreUnsupportedError('items');
        const deliveryPath =
          input.receipt.deliveryId === null
            ? null
            : deliveryPathFor(input.receipt.sourceInstanceId, input.receipt.deliveryId);
        const previousId = deliveryPath ? await tx.read(deliveryPath, z.string()) : null;
        const existing = await tx.receipt(input.receipt.id);
        if (existing || previousId) {
          const prior = previousId ? await tx.receipt(previousId) : null;
          if (!prior) throw new Error(`Source receipt id '${input.receipt.id}' already exists`);
          if (prior.contentDigest !== input.receipt.contentDigest)
            throw new SourceReceiptDigestConflictError(
              'Delivery identity was reused with different verified content'
            );
          return { receiptId: prior.id, replay: true };
        }
        const row: z.infer<typeof receiptSchema> = {
          ...input.receipt,
          outcome: input.outcome,
          reason: input.reason ?? null,
          createdAt: new Date().toISOString(),
          bindings: [
            ...input.bindings.map(intent => {
              const { startOverrides, ...storedIntent } = intent;
              return {
                receiptId: input.receipt.id,
                bindingId: intent.bindingId,
                bindingRevision: intent.bindingRevision,
                hostId: intent.hostId,
                status: 'pending' as const,
                ownerId: null,
                error: null,
                forgeRefusal: null,
                intent: storedIntent,
                startOverrides: startOverrides ?? null,
                requestIds: [],
              };
            }),
            ...(input.evaluatedBindings ?? []).map(item => ({
              receiptId: input.receipt.id,
              bindingId: item.bindingId,
              bindingRevision: item.bindingRevision,
              hostId: null,
              status: item.status,
              ownerId: null,
              error: item.reason,
              forgeRefusal: null,
              intent: null,
              startOverrides: null,
              requestIds: [],
            })),
          ],
        };
        receiptSchema.parse(row);
        tx.documents[pathFor('receipts', row.id)] = row;
        if (deliveryPath) tx.documents[deliveryPath] = row.id;
        return { receiptId: row.id, replay: false };
      }),
    hasStartReceiptForDelivery: (sourceInstanceId, deliveryId) =>
      query(
        async tx =>
          (await tx.read(deliveryPathFor(sourceInstanceId, deliveryId), z.string())) !== null
      ),
    getStartReceipt: id =>
      query(async tx => {
        const read = await tx.receiptDocument(id);
        const row = read?.receipt;
        const fields = row && receiptFieldsSchema.parse(row);
        const retried = row ? await retriedBy(row) : new Map<string, string>();
        return row && fields
          ? {
              ...fields,
              itemKey: null,
              retries: fields.retries ?? null,
              firedSource: fields.firedSource ?? null,
              outcome: row.outcome,
              reason: row.reason,
              bindings: await Promise.all(
                [...row.bindings]
                  .sort((a, b) => compareCodeUnits(a.bindingId, b.bindingId))
                  .flatMap(item =>
                    (item.requestIds.length ? item.requestIds : [null]).map(requestId =>
                      inspectBinding(tx, item, retried, requestId)
                    )
                  )
              ),
              damagedBindings: (read?.damaged ?? []).sort((a, b) =>
                compareCodeUnits(a.bindingId, b.bindingId)
              ),
            }
          : null;
      }),
    listStartReceipts: limit =>
      query(async () =>
        (await list('receipts', storedReceiptSchema))
          .sort(compareStartReceipts)
          .slice(0, validateStartReceiptLimit(limit))
          .map(({ id, sourceInstanceId, deliveryId, outcome, reason, receivedAt }) => ({
            id,
            sourceInstanceId,
            deliveryId,
            // The file store refuses a receipt that names an item.
            itemKey: null,
            outcome,
            reason,
            receivedAt,
          }))
      ),
    listPendingStartBindings: options =>
      query(async tx => {
        // Each receipt, and each binding of it, is read on its own: one damaged document or
        // binding must not hide every host's pending bindings.
        const damaged: DamagedStartReceipt[] = [];
        const rows: { binding: Binding; createdAt: string }[] = [];
        const wanted = options.receiptIds && new Set(options.receiptIds);
        for (const path of await documentPaths(root, 'receipts')) {
          let read: ReceiptDocument;
          try {
            read = readReceiptDocument(await readJson(join(root, path)), path);
          } catch (error) {
            if (wanted) continue;
            damaged.push({
              document: path,
              // It fails every host's drain until it reads, so the text says what clears it.
              error: new Error(
                `Invalid start receipt document '${path}'; repair or remove that file under the store directory`,
                { cause: error }
              ),
            });
            continue;
          }
          const { receipt } = read;
          if (wanted && !wanted.has(receipt.id)) continue;
          for (const binding of receipt.bindings)
            rows.push({ binding, createdAt: receipt.createdAt });
          damaged.push(...pendingDamage(read, path, options.hostId));
        }
        const bindings = await Promise.all(
          rows
            .filter(
              ({ binding }) =>
                binding.hostId === options.hostId &&
                CLAIMABLE_START_BINDING_STATUSES.includes(binding.status)
            )
            .sort(
              (a, b) =>
                compareCodeUnits(a.createdAt, b.createdAt) ||
                compareCodeUnits(a.binding.bindingId, b.binding.bindingId)
            )
            .slice(0, options.limit ?? 100)
            // A claimable binding was never refused, so nothing retried it.
            .map(({ binding }) => inspectBinding(tx, binding, new Map()))
        );
        return [...damaged, ...bindings];
      }),
    claimStartBindingPreparation: input =>
      write(async tx => {
        const item = await tx.binding(input);
        if (!item || !CLAIMABLE_START_BINDING_STATUSES.includes(item.status)) return false;
        item.status = 'preparing';
        item.ownerId = input.ownerId;
        return true;
      }),
    // `complete`, as the SQL store's `withdrawUnpreparedStart` says why.
    withdrawUnpreparedStart: input =>
      write(async tx => {
        const item = await tx.binding(input);
        if (!item || !CLAIMABLE_START_BINDING_STATUSES.includes(item.status)) return false;
        item.status = 'complete';
        item.withdrawnAt = new Date().toISOString();
        item.ownerId = null;
        item.error = null;
        return true;
      }),
    completeStartBindingPreparation: input =>
      write(async (tx, runs) => {
        const item = await tx.owned(input);
        if (!item?.intent) return null;
        // A limit counts per item, and this store keeps no items: refused, never let through.
        if (item.intent.limit !== undefined) {
          const reason = `Start limit '${item.intent.limit.name}' counts starts per item, and the file store keeps no items.`;
          item.status = 'rejected';
          item.error = reason;
          item.forgeRefusal = null;
          return { status: 'refused' as const, reason };
        }
        const result = await tx.admit(preparedBindingStart(item.intent, input), runs);
        item.status = 'complete';
        item.error = null;
        item.forgeRefusal = null;
        return result;
      }),
    failStartBindingPreparation: input =>
      write(async tx => {
        const item = await tx.owned(input);
        if (!item) return false;
        item.status = 'rejected';
        item.error = input.error;
        item.forgeRefusal = input.forgeRefusal ?? null;
        item.refusal = rejectedPreparationRefusal(input);
        return true;
      }),
    resetStartBindingPreparation: input =>
      write(async tx => {
        const item = await tx.owned(input);
        if (!item) return false;
        item.status = 'pending';
        item.ownerId = null;
        return true;
      }),
    replaceStartBindingIntent: input =>
      write(async tx => {
        const item = await tx.owned(input);
        if (!item?.intent) return false;
        // The recorded hand-off and pull request are kept, as the database store keeps their
        // columns.
        const { checkoutFrom, checkoutPr } = item.intent;
        // So are the fire's choices: they sit on the binding (see `bindingSchema`), stay out
        // of the intent an older binary parses strictly, and a file cannot set them — a
        // rebuilt intent carries none of its own.
        const {
          checkoutFrom: _replaced,
          checkoutPr: _replacedPr,
          startOverrides: _overrides,
          ...intent
        } = input.intent;
        item.intent = {
          ...intent,
          ...(checkoutFrom ? { checkoutFrom } : {}),
          ...(checkoutPr ? { checkoutPr } : {}),
        };
        item.bindingRevision = input.intent.bindingRevision;
        item.hostId = input.intent.hostId;
        return true;
      }),
    returnQueuedStartToPreparation: input =>
      write(async tx => {
        const row = await tx.request(input.requestId);
        const stored = await tx.storedBinding(input);
        if (row?.status !== 'queued' || !stored) return null;
        // Only what the write needs, as SQL reads columns: a binding whose intent does not
        // read leaves the queue too, and is then reported as pending.
        const item = queuedOn.parse(stored);
        if (!item.requestIds.includes(row.id)) return null;
        if (item.status !== 'complete')
          throw new Error(
            `Binding '${input.bindingId}' of receipt '${input.receiptId}' is not complete; request '${input.requestId}' stays queued`
          );
        // Withdrawn and dropped from the binding, so its next preparation is its one disposition.
        row.status = 'withdrawn';
        tx.documents[pathFor('requests', row.id)] = row;
        const slot = await tx.slot(row.resource);
        slot.queue = slot.queue.filter(id => id !== row.id);
        Object.assign(stored, {
          requestIds: item.requestIds.filter(id => id !== row.id),
          status: 'pending',
          ownerId: null,
        } satisfies Partial<Binding>);
        return row.launch;
      }),
  };
}

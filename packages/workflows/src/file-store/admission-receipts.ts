import {
  bindingSchema,
  deliveryPathFor,
  pathFor,
  readReceiptDocument,
  receiptFieldsSchema,
  receiptSchema,
  recordedStartId,
  requestSchema,
  storedReceiptSchema,
  type Binding,
  type Receipt,
  type ReceiptDocument,
  type StoredReceipt,
} from './admission-documents';
import { join } from 'node:path';
import { z } from 'zod';
import { isTerminalRunStatus, type WorkflowRun } from '../schemas/workflow-run';
import {
  CLAIMABLE_START_BINDING_STATUSES,
  OWED_START_BINDING_STATUSES,
  readResourceStartOrigin,
  sourceReceiptAcceptanceSchema,
  startBindingInspectionSchema,
  startCause,
  type SourceReceiptAcceptance,
} from '../schemas/resource-start';
import {
  SourceReceiptDigestConflictError,
  compareCodeUnits,
  compareStartReceipts,
  preparedBindingStart,
  startIdOf,
  startWithdrawn,
  validateStartReceiptLimit,
  type DamagedStartReceipt,
  type IResourceStartStore,
  type StartBindingInspection,
  type StartNotPrepared,
} from '../resource-start-store';
import {
  RefusedStartWithdrawnError,
  type OpenRestart,
  type StartStanding,
} from '../schemas/start-acceptance';
import { retryAhead, retryOverdueAt } from '../schemas/preparation-retry';
import {
  evaluatedBindingRefusal,
  maskedAcceptance,
  rejectedPreparationRefusal,
} from '../schemas/binding-refusal';
import { readJson, readSnapshot } from './commit';
import { FileStoreUnsupportedError } from './errors';
import { newStartIds } from '../start-ids';
import { disposition, documentPaths, type AdmissionTransaction } from './admission-transaction';

export type AdmissionWrite = <T>(
  call: (tx: AdmissionTransaction, runs: Map<string, WorkflowRun>) => Promise<T>
) => Promise<T>;
export type AdmissionQuery = <T>(call: (tx: AdmissionTransaction) => Promise<T>) => Promise<T>;

/** The columns that select a binding for a host's pending list, read apart from its intent. */
const pendingOn = bindingSchema.pick({ hostId: true, status: true });
/** Where a binding's start stands, read apart from its intent: its status and its requests. */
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
  | 'openRestarts'
  | 'completeHandOff'
  | 'hasStartReceiptForDelivery'
  | 'getStartReceipt'
  | 'findStart'
  | 'listStartReceipts'
  | 'listPendingStartBindings'
  | 'listStartsNotPrepared'
  | 'claimStartBindingPreparation'
  | 'withdrawStartBinding'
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
  /** Every receipt document, each read on its own, so one that does not read hides no other. */
  async function receiptDocuments(): Promise<
    { path: string; read: ReceiptDocument | { unread: unknown } }[]
  > {
    const documents: { path: string; read: ReceiptDocument | { unread: unknown } }[] = [];
    for (const path of await documentPaths(root, 'receipts'))
      try {
        documents.push({ path, read: readReceiptDocument(await readJson(join(root, path)), path) });
      } catch (unread) {
        documents.push({ path, read: { unread } });
      }
    return documents;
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
    { retried, recordedId }: { retried: ReadonlyMap<string, string>; recordedId: string | null },
    requestId: string | null = null
  ): Promise<StartBindingInspection> {
    // Rejoin the overrides the stored document keeps beside the intent (see `bindingSchema`).
    const { startOverrides, refusal, withdrawnAt, withdrawal, ...stored } = item;
    const inspection = startBindingInspectionSchema.parse({
      ...stored,
      retry: OWED_START_BINDING_STATUSES.includes(item.status) ? item.retry : null,
      intent: item.intent && startOverrides ? { ...item.intent, startOverrides } : item.intent,
    });
    const request = requestId ? await tx.request(requestId) : null;
    const requestStatus = request?.status ?? null;
    return {
      ...inspection,
      startId: startIdOf({ requestId, recordedId }),
      codebaseId: null,
      ...(refusal === undefined ? {} : { refusal }),
      ...(withdrawal === undefined ? {} : { withdrawal }),
      requestId,
      requestStatus,
      withdrawn: startWithdrawn({ withdrawnAt, requestStatus }),
      disposition: request && request.status !== 'withdrawn' ? disposition(request) : null,
      retriedBy: retried.get(item.bindingId) ?? null,
    };
  }
  /** Refuses a retry of a refused start that was withdrawn. */
  async function assertRefusalNotWithdrawn(
    tx: AdmissionTransaction,
    { receipt: { retries }, bindings, evaluatedBindings = [] }: SourceReceiptAcceptance
  ): Promise<void> {
    if (retries === undefined) return;
    const refused = await tx.receipt(retries);
    for (const { bindingId } of [...bindings, ...evaluatedBindings])
      if ((await tx.binding({ receiptId: retries, bindingId }))?.withdrawnAt !== undefined)
        throw new RefusedStartWithdrawnError({
          startId: refused && recordedStartId(refused, bindingId),
          receiptId: retries,
          bindingId,
        });
  }
  /** Where the start of `binding` stands while it waits or its run is live, else undefined. */
  async function openStanding(
    tx: AdmissionTransaction,
    binding: StoredReceipt['bindings'][number]
  ): Promise<Omit<StartStanding, 'startId'> | undefined> {
    const { status, requestIds } = queuedOn.parse(binding);
    if (OWED_START_BINDING_STATUSES.includes(status)) return { status: 'pending', runId: null };
    for (const id of requestIds) {
      const request = await tx.read(pathFor('requests', id), requestSchema.pick({ status: true }));
      if (request?.status === 'queued') return { status: 'queued', runId: id };
      if (request?.status !== 'admitted') continue;
      const run = await readSnapshot(root, id);
      if (run && !isTerminalRunStatus(run.status)) return { status: 'admitted', runId: id };
    }
    return undefined;
  }
  /** The receipts that restart a run of `runIds`, each with that run, oldest first. */
  async function restartsOf(
    runIds: readonly string[]
  ): Promise<{ runId: string; receipt: StoredReceipt }[]> {
    const restarts: { runId: string; receipt: StoredReceipt }[] = [];
    for (const path of await documentPaths(root, 'receipts')) {
      let receipt: StoredReceipt;
      try {
        receipt = storedReceiptSchema.parse(await readJson(join(root, path)));
      } catch (error) {
        if (!(error instanceof z.ZodError || error instanceof SyntaxError)) throw error;
        // It names no run, and one damaged document must not refuse every restart: the drain
        // reports it (`listPendingStartBindings`).
        continue;
      }
      const cause = startCause(receipt);
      if (cause.kind === 'restart' && runIds.includes(cause.runId))
        restarts.push({ runId: cause.runId, receipt });
    }
    return restarts.sort((a, b) => compareStartReceipts(b.receipt, a.receipt));
  }
  /** See `IStartAcceptanceStore.openRestarts`. */
  async function openRestarts(
    tx: AdmissionTransaction,
    runIds: readonly string[]
  ): Promise<ReadonlyMap<string, OpenRestart>> {
    const open = new Map<string, OpenRestart>();
    if (runIds.length === 0) return open;
    for (const { runId, receipt } of await restartsOf(runIds))
      for (const binding of receipt.bindings) {
        const standing = open.has(runId) ? undefined : await openStanding(tx, binding);
        if (standing)
          open.set(runId, {
            ...standing,
            startId: startIdOf({
              requestId: standing.runId,
              recordedId: recordedStartId(receipt, binding.bindingId),
            }),
            receiptId: receipt.id,
          });
      }
    return open;
  }
  /**
   * The receipt `input` repeats: the open restart of the run it restarts, or the one its
   * delivery was recorded as. Undefined when it is new.
   */
  async function replayed(
    tx: AdmissionTransaction,
    { receipt }: SourceReceiptAcceptance,
    deliveryPath: string | null
  ): Promise<{ receiptId: string; replay: true } | undefined> {
    const cause = startCause(receipt);
    const open =
      cause.kind === 'restart' ? (await openRestarts(tx, [cause.runId])).get(cause.runId) : null;
    if (open) return { receiptId: open.receiptId, replay: true };
    const previousId = deliveryPath ? await tx.read(deliveryPath, z.string()) : null;
    if (!previousId && !(await tx.receipt(receipt.id))) return undefined;
    const prior = previousId ? await tx.receipt(previousId) : null;
    if (!prior) throw new Error(`Source receipt id '${receipt.id}' already exists`);
    if (prior.contentDigest !== receipt.contentDigest)
      throw new SourceReceiptDigestConflictError(
        'Delivery identity was reused with different verified content'
      );
    return { receiptId: prior.id, replay: true };
  }
  return {
    // A hand-off is owed only by a run on an item, which this store never holds.
    completeHandOff: async () => {
      throw new FileStoreUnsupportedError('items');
    },
    acceptStartReceipt: acceptance =>
      write(async tx => {
        sourceReceiptAcceptanceSchema.parse(acceptance);
        const input = maskedAcceptance(acceptance);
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
        const replay = await replayed(tx, input, deliveryPath);
        if (replay) return replay;
        await assertRefusalNotWithdrawn(tx, input);
        const startIds = newStartIds(input);
        const row: z.infer<typeof receiptSchema> = {
          ...input.receipt,
          outcome: input.outcome,
          reason: input.reason ?? null,
          createdAt: new Date().toISOString(),
          startIds: Object.fromEntries(
            [
              ...input.bindings,
              ...(input.evaluatedBindings ?? []).filter(({ status }) => status === 'rejected'),
            ].map(({ bindingId }) => [bindingId, startIds(bindingId)])
          ),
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
                retry: null,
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
              retry: null,
              refusal: evaluatedBindingRefusal(item, input.route),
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
    openRestarts: runIds => query(tx => openRestarts(tx, runIds)),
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
                      inspectBinding(
                        tx,
                        item,
                        { retried, recordedId: recordedStartId(row, item.bindingId) },
                        requestId
                      )
                    )
                  )
              ),
              damagedBindings: (read?.damaged ?? []).sort((a, b) =>
                compareCodeUnits(a.bindingId, b.bindingId)
              ),
            }
          : null;
      }),
    findStart: id =>
      query(async tx => {
        for (const { read } of await receiptDocuments()) {
          if ('unread' in read) continue;
          const recorded = Object.entries(read.receipt.startIds ?? {}).find(
            ([, startId]) => startId === id
          );
          if (recorded) return { receiptId: read.receipt.id, bindingId: recorded[0] };
        }
        const request = await tx.request(id);
        return (request && readResourceStartOrigin(request.launch.run.metadata)) ?? null;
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
        // One damaged document or binding must not hide every host's pending bindings.
        const damaged: DamagedStartReceipt[] = [];
        const rows: { binding: Binding; receipt: Receipt }[] = [];
        const wanted = options.receiptIds && new Set(options.receiptIds);
        for (const { path, read } of await receiptDocuments()) {
          if ('unread' in read) {
            if (wanted) continue;
            damaged.push({
              document: path,
              // It fails every host's drain until it reads, so the text says what clears it.
              error: new Error(
                `Invalid start receipt document '${path}'; repair or remove that file under the store directory`,
                { cause: read.unread }
              ),
            });
            continue;
          }
          const { receipt } = read;
          if (wanted && !wanted.has(receipt.id)) continue;
          for (const binding of receipt.bindings) rows.push({ binding, receipt });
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
                compareCodeUnits(a.receipt.createdAt, b.receipt.createdAt) ||
                compareCodeUnits(a.binding.bindingId, b.binding.bindingId)
            )
            .slice(0, options.limit ?? 100)
            // A claimable binding was never refused, so nothing retried it.
            .map(({ binding, receipt }) =>
              inspectBinding(tx, binding, {
                retried: new Map(),
                recordedId: recordedStartId(receipt, binding.bindingId),
              })
            )
        );
        return [...damaged, ...bindings];
      }),
    // An operator's holds do not exist here, so none keeps a start. A document that does not read
    // is `listPendingStartBindings`' to report.
    listStartsNotPrepared: () =>
      query(async () => {
        const waiting: (StartNotPrepared & { createdAt: string })[] = [];
        for (const { read } of await receiptDocuments()) {
          if ('unread' in read) continue;
          const { id: receiptId, receivedAt, createdAt, bindings } = read.receipt;
          for (const { bindingId, hostId, status, error, retry, intent } of bindings)
            if (
              CLAIMABLE_START_BINDING_STATUSES.includes(status) &&
              hostId !== null &&
              error !== null &&
              (retry === null || retryOverdueAt(retry) <= Date.now())
            )
              waiting.push({
                startId: recordedStartId(read.receipt, bindingId),
                receiptId,
                bindingId,
                hostId,
                workflow: intent?.launch.workflowName ?? null,
                reason: error,
                receivedAt,
                createdAt,
              });
        }
        return waiting
          .sort(
            (a, b) =>
              compareCodeUnits(a.createdAt, b.createdAt) ||
              compareCodeUnits(a.bindingId, b.bindingId)
          )
          .map(({ createdAt: _, ...start }) => start);
      }),
    claimStartBindingPreparation: input =>
      write(async tx => {
        const item = await tx.binding(input);
        if (!item || !CLAIMABLE_START_BINDING_STATUSES.includes(item.status)) return false;
        if (retryAhead(item.retry, new Date())) return false;
        item.status = 'preparing';
        item.ownerId = input.ownerId;
        return true;
      }),
    // `complete`, as the SQL store's `withdrawStartBinding` says why.
    withdrawStartBinding: ({ from, act, ...input }) =>
      write(async tx => {
        const item = await tx.binding(input);
        if (!item) return false;
        if (from === 'refused') {
          const receipt = await tx.receipt(input.receiptId);
          if (item.status !== 'rejected' || !receipt) return false;
          if ((await retriedBy(receipt)).has(item.bindingId)) return false;
        } else {
          if (!CLAIMABLE_START_BINDING_STATUSES.includes(item.status)) return false;
          item.error = null;
        }
        item.status = 'complete';
        item.withdrawnAt = new Date().toISOString();
        item.withdrawal = { at: item.withdrawnAt, ...act };
        item.ownerId = null;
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
        item.retry = null;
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
        item.error = input.problem ?? null;
        item.retry = input.retry ?? null;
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
        // A start an older binary recorded has no id: it keeps the one it was queued under.
        const receipt = (await tx.receiptDocument(input.receiptId))?.document;
        if (receipt) receipt.startIds = { [input.bindingId]: row.id, ...receipt.startIds };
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

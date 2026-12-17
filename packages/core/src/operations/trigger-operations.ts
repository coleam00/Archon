/**
 * The trigger operations: `archon trigger retry`, which starts a refused binding start again
 * (by its receipt) or finishes a hand-off trigger files that did not read left incomplete (by
 * the stopped item's ref); and the repairs of a stuck start, `trigger withdraw` (an untouched
 * queued request leaves its queue, its captured source with it) and `trigger
 * recover-preparation` (a binding whose preparation owner stopped is pending again). Each is
 * the implementation of its declaration in `./operator-declarations`; the operator table
 * (`./operator-operations`) holds them, and every surface reaches them through it.
 *
 * Core records the retry (`retryRefusedStart`, `retryHandOff`); starting what it wrote is the
 * surface's, as for the starts an answer's settlement writes: the CLI prepares it before the
 * operation reads it back, and a server's drain prepares it on its host.
 */
import type { IWorkflowStore } from '@archon/workflows/store';
import { stoppedRunIdOfRef } from '@archon/workflows/attention-item-refs';
import {
  bindingRefusalSchema,
  refusedRetryCommand,
} from '@archon/workflows/schemas/binding-refusal';
import { z } from 'zod';
import type { HandOffFile } from '../workflows/retry-handoff';
import { withdrawQueuedStart } from '../workflows/queued-launch-source';
import { attentionStartSchema } from './attention-operations';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { itemActor } from './item-act';
import { notPermittedRefusalSchema, type RunActor } from './run-authorization';
import { itemEndBlockerSchema } from '@archon/workflows/schemas/item-end';
import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import { readStartBack } from './start-read-back';
import { snapshotNote, type TriggerRetryDeps } from './trigger-retry';

/** A listed file a hand-off retry could not hand on: it still does not read, or its asks are open. */
const notHandedOnFileSchema = z.discriminatedUnion('status', [
  z.object({
    file: z.string(),
    status: z.literal('still_unread'),
    reason: z.string(),
    fix: z.string(),
  }),
  z.object({ file: z.string(), status: z.literal('waits_for_asks') }),
]);

export const triggerRetryRefusalSchema = z.discriminatedUnion('code', [
  /** No receipt has this id. */
  z.object({ code: z.literal('unknown_receipt'), message: z.string() }),
  /** The receipt has no refused start, or the binding named was not refused. */
  z.object({ code: z.literal('not_refused'), message: z.string() }),
  /** The receipt refused several starts; `refused` lists them, and the input must name one. */
  z.object({
    code: z.literal('binding_required'),
    message: z.string(),
    refused: z.array(z.string()),
  }),
  /**
   * The start cannot be started again: it recorded none (refused while its inputs were
   * mapped), or for a start a run caused, its trigger file was removed or changed since.
   */
  z.object({ code: z.literal('not_retryable'), message: z.string() }),
  /**
   * A grant was asked for a start not refused at its start limit, or one that already grants
   * another limit: a grant raises only the limit the start was refused at.
   */
  z.object({ code: z.literal('not_grantable'), message: z.string() }),
  /**
   * A grant was asked while the item is not stopped: `blocker` is what is active or waiting on
   * it (a live run, a queued start of a step, an open ask or wait), as an end is refused on.
   * Nothing was written.
   */
  z.object({ code: z.literal('item_active'), message: z.string(), blocker: itemEndBlockerSchema }),
  /** A grant was asked while an end holds on the item (`endId`). Nothing was written. */
  z.object({ code: z.literal('item_ended'), message: z.string(), endId: z.string() }),
  /**
   * The retry was written and refused again, with the current reason. `receiptId` is the
   * retry's receipt, linked to the refused one; retry that one once the cause is fixed.
   * `snapshot` and `bindingRevision` as in the result.
   */
  z.object({
    code: z.literal('refused_again'),
    message: z.string(),
    receiptId: z.string(),
    replay: z.boolean(),
    /** The refusal in words, with its fix when the engine knows one. */
    reason: z.string(),
    /** The refusal as the binding recorded it, when it recorded one. */
    refusal: bindingRefusalSchema.optional(),
    bindingRevision: z.string().nullable(),
    snapshot: z.boolean(),
  }),
  /** The ref names no stopped item: it is not a `stopped:<run-id>` ref, or no run has the id. */
  z.object({ code: z.literal('unknown_ref'), message: z.string() }),
  /** The stopped run's stop lists no trigger file that did not read: its hand-off is complete. */
  z.object({ code: z.literal('not_incomplete'), message: z.string() }),
  /**
   * No listed file could be handed on, and nothing was written: each still does not read
   * (with why and its fix), or binds the run's asks, which are still open.
   */
  z.object({
    code: z.literal('not_handed_on'),
    message: z.string(),
    files: z.array(notHandedOnFileSchema),
  }),
  /** The run's recorded workflow cannot be read, so its end cannot be handed on again. */
  z.object({ code: z.literal('end_unreadable'), message: z.string() }),
  /** Only the operator side or an admin may retry a start: a refused start has no starter. */
  notPermittedRefusalSchema,
  inputInvalidRefusalSchema,
]);
export type TriggerRetryRefusal = z.infer<typeof triggerRetryRefusalSchema>;

export const triggerRetryRefusals = refusalSet({
  name: 'TriggerRetryRefusal',
  schema: triggerRetryRefusalSchema,
  kinds: {
    unknown_receipt: 'unknown',
    not_refused: 'conflict',
    binding_required: 'invalid',
    not_retryable: 'conflict',
    not_grantable: 'conflict',
    item_active: 'conflict',
    item_ended: 'conflict',
    refused_again: 'conflict',
    unknown_ref: 'unknown',
    not_incomplete: 'conflict',
    not_handed_on: 'conflict',
    end_unreadable: 'conflict',
    not_permitted: 'forbidden',
    input_invalid: 'invalid',
  },
  described: {
    unknown: 'No receipt has this id, or the ref names no stopped item',
    forbidden: 'Only the operator side or an admin may retry a refused start',
    conflict:
      'The binding was not refused, cannot be retried, was not refused at its start limit or its item is not stopped when a grant was asked, or its retry was refused again with the current reason; or the hand-off is complete or none of its files can be handed on yet',
    invalid: 'The request does not name one refused start or one stopped item',
  },
});

const { refuse } = triggerRetryRefusals;

export const triggerRetryInputSchema = z.union(
  [
    z.strictObject({
      receipt: z
        .string()
        .min(1)
        .describe('The refused receipt, as the attention queue or the trigger list names it'),
      /** The refused binding to retry; needed only when the receipt refused several. */
      binding: z.string().min(1).optional(),
      grant: z
        .literal(true)
        .optional()
        .describe(
          'Admit a start refused at its start limit as one more start of that limit, recorded as granted by the caller'
        ),
    }),
    z.strictObject({
      ref: z
        .string()
        .min(1)
        .describe(
          'Instead of receipt: the stopped item whose hand-off is incomplete, by the ref the attention queue lists'
        ),
    }),
  ],
  {
    error:
      'Name one refused start with receipt (and binding when it refused several), or one stopped item whose hand-off is incomplete with ref.',
  }
);

/**
 * A retry that was not refused again: its receipt, linked to the refused one (`retries`), and
 * where its start stands. `replay` when this start was retried before. `snapshot` when the
 * start ran as recorded at binding revision `bindingRevision` (a fire, a schedule, a webhook
 * or a label): a fix to the binding since then is not in it, so fire the binding to run its
 * current definition. A start a run caused is checked against its unchanged trigger file.
 * `granted` names the start limit a granted retry raised and who granted it; null for a plain
 * retry.
 */
const receiptRetryResultSchema = z.object({
  receiptId: z.string(),
  retries: z.string(),
  bindingId: z.string(),
  replay: z.boolean(),
  bindingRevision: z.string().nullable(),
  snapshot: z.boolean(),
  granted: z.object({ limit: z.string(), by: z.string() }).nullable(),
  start: attentionStartSchema,
});

/**
 * What a hand-off retry did with each file the stop listed: `handed_on` with the starts it
 * made, each as its receipt reads once the surface started it, a refused binding with its
 * reason; `replay` when it was already handed on (by another retry, or by the settlement of
 * the run's asks); or why it was not handed on.
 */
const handOffRetryResultSchema = z.object({
  ref: z.string(),
  runId: z.string(),
  files: z.array(
    z.discriminatedUnion('status', [
      z.object({
        file: z.string(),
        status: z.literal('handed_on'),
        starts: z.array(attentionStartSchema),
      }),
      z.object({ file: z.string(), status: z.literal('replay') }),
      ...notHandedOnFileSchema.options,
    ])
  ),
});

export const triggerRetryResultSchema = z.union([
  receiptRetryResultSchema,
  handOffRetryResultSchema,
]);
export type TriggerRetryResult = z.infer<typeof triggerRetryResultSchema>;
type HandOffRetryResult = z.infer<typeof handOffRetryResultSchema>;

const operation = operationOver<TriggerRetryDeps>();

/**
 * Start a refused binding start again, from the start it recorded; or hand a stopped run's end
 * on to the trigger files that did not read when it completed.
 */
const triggerRetry = operation(operatorDeclarations.triggerRetry, {
  input: triggerRetryInputSchema,
  result: triggerRetryResultSchema,
  refusals: {
    set: triggerRetryRefusals,
    codes: [
      'unknown_receipt',
      'not_refused',
      'binding_required',
      'not_retryable',
      'not_grantable',
      'item_active',
      'item_ended',
      'refused_again',
      'unknown_ref',
      'not_incomplete',
      'not_handed_on',
      'end_unreadable',
    ],
  },
  run: async (deps, input, actor) => {
    if ('ref' in input) return retryHandOffOf(deps, input.ref);
    const result = await deps.triggerRetry.retry(
      input.receipt,
      input.binding,
      input.grant === true ? { by: grantorOf(actor) } : undefined
    );
    switch (result.kind) {
      case 'unknown_receipt':
      case 'not_refused':
      case 'not_retryable':
      case 'not_grantable':
        return refuse({ code: result.kind, message: result.message });
      case 'binding_required':
        return refuse({ code: result.kind, message: result.message, refused: result.refused });
      case 'item_active':
        return refuse({ code: result.kind, message: result.message, blocker: result.blocker });
      case 'item_ended':
        return refuse({ code: result.kind, message: result.message, endId: result.endId });
      case 'retried': {
        // The retry's start, as its receipt reads once the surface started it.
        const {
          start,
          inspected,
          refused: refusedAgain,
        } = await readStartBack(
          deps.triggerRetry.getStartReceipt,
          result.receiptId,
          result.acceptance
        );
        if (refusedAgain !== undefined)
          return refuse({
            code: 'refused_again',
            // The cause comes last, so nothing is appended to text that may end in its own period.
            message: `The retry was refused again. Fix the cause, then retry it with ${refusedRetryCommand(result.receiptId, undefined, refusedAgain.refusal)}.${result.snapshot ? ` ${snapshotNote(result.bindingRevision)}` : ''} The cause: ${refusedAgain.reason}`,
            receiptId: result.receiptId,
            replay: result.replay,
            ...refusedAgain,
            bindingRevision: result.bindingRevision,
            snapshot: result.snapshot,
          });
        return {
          ok: true,
          result: {
            receiptId: result.receiptId,
            retries: input.receipt,
            bindingId: result.bindingId,
            replay: result.replay,
            bindingRevision: result.bindingRevision,
            snapshot: result.snapshot,
            granted: grantedIn(inspected, result.bindingId),
            start,
          },
        };
      }
    }
  },
});

/**
 * Who a grant is recorded as from, as an answer or an end names its actor (`itemActor`): the
 * operator by its token's or declared name, else the install operator; a user by id. The
 * table lets only the operator or an admin through, so the caller is known.
 */
function grantorOf(actor: RunActor): string {
  const by = itemActor(actor);
  if (by === null) throw new Error('A grant needs a caller the operator table identified.');
  return 'declared' in by ? by.declared : by.userId;
}

/** The grant the retry's binding records, as stored: on a replay, the first caller's. */
function grantedIn(
  inspected: StartReceiptInspection | null,
  bindingId: string
): { limit: string; by: string } | null {
  const intent = inspected?.bindings.find(binding => binding.bindingId === bindingId)?.intent;
  return intent?.limit === undefined || intent.grantedBy === undefined
    ? null
    : { limit: intent.limit.name, by: intent.grantedBy };
}

/** The hand-off retry of the stopped item `ref` names, each start read back once started. */
async function retryHandOffOf(deps: TriggerRetryDeps, ref: string) {
  const runId = stoppedRunIdOfRef(ref);
  const result =
    runId === undefined
      ? ({
          kind: 'unknown_ref',
          message: `'${ref}' is not the ref of a stopped item: a hand-off is retried by the ref attention lists the item under, \`stopped:\` and its run's id.`,
        } as const)
      : await deps.triggerRetry.retryHandOff(runId);
  switch (result.kind) {
    case 'unknown_ref':
    case 'not_incomplete':
    case 'end_unreadable':
      return refuse({ code: result.kind, message: result.message });
    case 'not_handed_on':
      return refuse({
        code: result.kind,
        message: result.message,
        files: result.files.flatMap(file =>
          file.status === 'still_unread' || file.status === 'waits_for_asks' ? [file] : []
        ),
      });
    case 'retried': {
      const files: HandOffRetryResult['files'] = [];
      for (const file of result.files) files.push(await handOffFileOf(deps, file));
      return { ok: true as const, result: { ref, runId: result.runId, files } };
    }
  }
}

async function handOffFileOf(
  deps: TriggerRetryDeps,
  file: HandOffFile
): Promise<HandOffRetryResult['files'][number]> {
  if (file.status !== 'handed_on') return file;
  const starts = [];
  for (const written of file.written)
    starts.push(
      (await readStartBack(deps.triggerRetry.getStartReceipt, written.receipt.id, written)).start
    );
  return { file: file.file, status: 'handed_on', starts };
}

/** What the repairs of a stuck start write. */
export interface TriggerRepairDeps {
  triggerRepairs: {
    store: Pick<IWorkflowStore, 'withdrawQueuedResourceStart' | 'resetStartBindingPreparation'>;
  };
}

const repair = operationOver<TriggerRepairDeps>();

const triggerWithdrawRefusalSchema = z.discriminatedUnion('code', [
  /** No untouched queued request has this id: it was admitted, started or already withdrawn. */
  z.object({ code: z.literal('not_queued'), message: z.string() }),
  /** Only the operator side or an admin may withdraw a start: a stuck start has no starter. */
  notPermittedRefusalSchema,
  inputInvalidRefusalSchema,
]);

const triggerWithdrawRefusals = refusalSet({
  name: 'TriggerWithdrawRefusal',
  schema: triggerWithdrawRefusalSchema,
  kinds: { not_queued: 'conflict', not_permitted: 'forbidden', input_invalid: 'invalid' },
  described: {
    conflict: 'No untouched queued request has this id',
    forbidden: 'Only the operator side or an admin may withdraw a queued start',
    invalid: 'The request does not name one queued request',
  },
});

/**
 * A withdrawn request, and what became of the source its launch captured: `released` (or it
 * captured none), `unreadable_launch` when its stored launch did not read so no source could be
 * found, or `left` with why its removal failed, so storage needs inspecting.
 */
const triggerWithdrawResultSchema = z.discriminatedUnion('source', [
  z.object({ requestId: z.string(), source: z.literal('released') }),
  z.object({ requestId: z.string(), source: z.literal('unreadable_launch') }),
  z.object({ requestId: z.string(), source: z.literal('left'), problem: z.string() }),
]);
export type TriggerWithdrawResult = z.infer<typeof triggerWithdrawResultSchema>;

/** Withdraw an untouched queued start request and release the source its launch captured. */
const triggerWithdraw = repair(operatorDeclarations.triggerWithdraw, {
  input: z.strictObject({
    request: z.string().min(1).describe('The queued request, as `trigger inspect` names it'),
  }),
  result: triggerWithdrawResultSchema,
  refusals: { set: triggerWithdrawRefusals, codes: ['not_queued'] },
  run: async (deps, input) => {
    const withdrawn = await withdrawQueuedStart(deps.triggerRepairs.store, input.request);
    if (withdrawn === null)
      return triggerWithdrawRefusals.refuse({
        code: 'not_queued',
        message: `No untouched queued request has id ${input.request}: it was admitted, started or already withdrawn. Read where it stands (on the CLI: archon trigger inspect ${input.request}).`,
      });
    return { ok: true, result: { requestId: input.request, ...withdrawn } };
  },
});

const triggerRecoverPreparationRefusalSchema = z.discriminatedUnion('code', [
  /**
   * The binding is not preparing under the owner named: another process claimed it since,
   * its preparation ended, or the receipt has no such binding. Nothing was reset.
   */
  z.object({ code: z.literal('owner_changed'), message: z.string() }),
  /** Only the operator side or an admin may recover a preparation: a stuck start has no starter. */
  notPermittedRefusalSchema,
  inputInvalidRefusalSchema,
]);

const triggerRecoverPreparationRefusals = refusalSet({
  name: 'TriggerRecoverPreparationRefusal',
  schema: triggerRecoverPreparationRefusalSchema,
  kinds: { owner_changed: 'conflict', not_permitted: 'forbidden', input_invalid: 'invalid' },
  described: {
    conflict: 'The binding is not preparing under the owner named',
    forbidden: 'Only the operator side or an admin may recover a preparation',
    invalid: 'The request does not name one binding and its owner, or does not confirm with yes',
  },
});

const triggerRecoverPreparationResultSchema = z.object({
  receiptId: z.string(),
  bindingId: z.string(),
});

/**
 * Put a binding whose preparation owner stopped back to pending, so its host's next drain
 * prepares it. `owner` is compared and set in one write: a binding another process claimed
 * since is left alone. `yes` is the caller's confirmation that the owner has stopped, which
 * nothing here can prove.
 */
const triggerRecoverPreparation = repair(operatorDeclarations.triggerRecoverPreparation, {
  input: z.strictObject({
    receipt: z.string().min(1).describe('The receipt whose binding is stuck in preparation'),
    binding: z.string().min(1).describe('The binding stuck in preparation'),
    owner: z.string().min(1).describe('The preparation owner the receipt records'),
    yes: z
      .literal(true, { error: 'Confirm the recorded owner process has stopped: yes' })
      .describe('Confirm the recorded owner process has stopped'),
  }),
  result: triggerRecoverPreparationResultSchema,
  refusals: { set: triggerRecoverPreparationRefusals, codes: ['owner_changed'] },
  run: async (deps, input) => {
    const reset = await deps.triggerRepairs.store.resetStartBindingPreparation({
      receiptId: input.receipt,
      bindingId: input.binding,
      ownerId: input.owner,
    });
    if (!reset)
      return triggerRecoverPreparationRefusals.refuse({
        code: 'owner_changed',
        message: `Binding ${input.binding} of receipt ${input.receipt} is not preparing under owner ${input.owner}; nothing was reset. Read the receipt again for who prepares it now (on the CLI: archon trigger inspect ${input.receipt}).`,
      });
    return {
      ok: true,
      result: { receiptId: input.receipt, bindingId: input.binding },
    };
  },
});

/** The trigger operations; each is an entry on the operator table. */
export const triggerOperationEntries = {
  triggerRetry,
  triggerWithdraw,
  triggerRecoverPreparation,
} as const;

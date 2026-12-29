/**
 * The trigger operations: `archon trigger retry`, which starts a refused binding start again
 * (by its receipt) or finishes a hand-off trigger files that did not read left incomplete (by
 * the stopped item's ref); and the repairs of a stuck start, `trigger withdraw` (a start that
 * has not run is dropped: unprepared, queued with its captured source, or refused on no item) and `trigger
 * recover-preparation` (a binding whose preparation owner stopped is pending again). Each is
 * the implementation of its declaration in `./operator-declarations`; the operator table
 * (`./operator-operations`) holds them, and every surface reaches them through it.
 *
 * Core records the retry (`retryRefusedStart`, `retryHandOff`); starting what it wrote is the
 * surface's, as for the starts an answer's settlement writes: the CLI prepares it before the
 * operation reads it back, and a server's drain prepares it on its host.
 */
import { refusalRetryCommand } from '@archon/workflows/trigger-commands';
import type { IWorkflowStore } from '@archon/workflows/store';
import { stoppedRunIdOfRef } from '@archon/workflows/attention-item-refs';
import { bindingRefusalSchema } from '@archon/workflows/schemas/binding-refusal';
import { z } from 'zod';
import type { HandOffFile } from '../workflows/retry-handoff';
import { withdrawStart, type WithdrawStartStore } from '../workflows/withdraw-start';
import { attentionStartSchema } from './attention-operations';
import { itemAct } from './item-act';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema } from './run-authorization';
import { answerStart, startsOf, startUnreadableRefusalSchema } from './start-read-back';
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
   * mapped), it keeps none (refused after it was recorded, with no intent kept), or for a
   * start a run caused, its trigger file was removed or changed since.
   */
  z.object({ code: z.literal('not_retryable'), message: z.string() }),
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
  startUnreadableRefusalSchema,
  /**
   * `grant` was asked on a start that cannot be granted one more start: it was not refused at
   * a start limit, it no longer stops its item (the message says what answered or holds it), it
   * was already retried, or a grant of it was already used. Nothing was written.
   */
  z.object({ code: z.literal('not_grantable'), message: z.string() }),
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
    refused_again: 'conflict',
    start_unreadable: 'conflict',
    not_grantable: 'conflict',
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
      'The binding was not refused, cannot be retried or granted, or its retry was refused again with the current reason; or the hand-off is complete or none of its files can be handed on yet',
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
        .boolean()
        .optional()
        .describe(
          'Allow this start one more time past the start limit that refused it, recording who granted it; only for a refusal at a start limit that still stops its item, once per refusal'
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
 * where its start stands. `replay` when this start was already started again, by an earlier retry
 * or, for a restart, by a later restart of its run that is still open: `receiptId` is that one's. `snapshot` when the
 * start ran as recorded at binding revision `bindingRevision` (a fire, a schedule, a webhook
 * or a label): a fix to the binding since then is not in it, so fire the binding to run its
 * current definition. A start a run caused is checked against its unchanged trigger file.
 */
const receiptRetryResultSchema = z.object({
  receiptId: z.string(),
  retries: z.string(),
  bindingId: z.string(),
  replay: z.boolean(),
  /** The retry carries an operator's grant of one more start past its start limit. */
  granted: z.boolean(),
  bindingRevision: z.string().nullable(),
  snapshot: z.boolean(),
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
      'refused_again',
      'start_unreadable',
      'not_grantable',
      'unknown_ref',
      'not_incomplete',
      'not_handed_on',
      'end_unreadable',
    ],
  },
  run: async (deps, input, actor, via) => {
    if ('ref' in input) return retryHandOffOf(deps, input.ref);
    const result = await deps.triggerRetry.retry(
      input.receipt,
      input.binding,
      input.grant === true ? await itemAct(deps.triggerRetry, actor, via) : undefined
    );
    switch (result.kind) {
      case 'unknown_receipt':
      case 'not_refused':
      case 'not_retryable':
      case 'not_grantable':
        return refuse({ code: result.kind, message: result.message });
      case 'binding_required':
        return refuse({ code: result.kind, message: result.message, refused: result.refused });
      case 'retried': {
        // The retry's start, as its receipt reads once the surface started it.
        const read = await answerStart(deps.triggerRetry, result.receiptId, result.acceptance);
        if ('unreadable' in read) return refuse(read.unreadable);
        const { start, refused: refusedAgain } = read;
        if (refusedAgain !== undefined)
          return refuse({
            code: 'refused_again',
            // The cause comes last, so nothing is appended to text that may end in its own period.
            message: `The retry was refused again. Fix the cause, then retry it with ${refusalRetryCommand({ receipt: result.receiptId }, refusedAgain.refusal)}.${result.snapshot ? ` ${snapshotNote(result)}` : ''} The cause: ${refusedAgain.reason}`,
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
            granted: result.granted,
            bindingRevision: result.bindingRevision,
            snapshot: result.snapshot,
            start,
          },
        };
      }
    }
  },
});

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
  const starts = await startsOf(deps.triggerRetry.getStartReceipt, file.written);
  return { file: file.file, status: 'handed_on', starts };
}

/** What the repairs of a stuck start write. */
export interface TriggerRepairDeps {
  triggerRepairs: {
    store: WithdrawStartStore &
      Pick<IWorkflowStore, 'resetStartBindingPreparation' | 'getWorkflowRun'>;
  };
}

const repair = operationOver<TriggerRepairDeps>();

const triggerWithdrawRefusalSchema = z.discriminatedUnion('code', [
  /** No start receipt and no start request has this id, or the receipt has no such binding. */
  z.object({ code: z.literal('unknown_start'), message: z.string() }),
  /**
   * The start is past withdrawal; the message says where it stands: admitted, skipped, already
   * withdrawn, or refused and since retried or answered on its item.
   */
  z.object({ code: z.literal('not_queued'), message: z.string() }),
  /**
   * The refused start stops its item, which would sit still with nothing showing it; the message
   * names what does move it on: starting it again, or ending the item.
   */
  z.object({ code: z.literal('stops_item'), message: z.string() }),
  /** A process is preparing the start, which is left to it; the message names its owner. */
  z.object({ code: z.literal('preparing'), message: z.string() }),
  /** The receipt has several starts to withdraw; `bindings` lists them, and the input must name one. */
  z.object({
    code: z.literal('binding_required'),
    message: z.string(),
    bindings: z.array(z.string()),
  }),
  startUnreadableRefusalSchema,
  /** Only the operator side or an admin may withdraw a start: a stuck start has no starter. */
  notPermittedRefusalSchema,
  inputInvalidRefusalSchema,
]);

const triggerWithdrawRefusals = refusalSet({
  name: 'TriggerWithdrawRefusal',
  schema: triggerWithdrawRefusalSchema,
  kinds: {
    unknown_start: 'unknown',
    not_queued: 'conflict',
    stops_item: 'conflict',
    preparing: 'conflict',
    binding_required: 'invalid',
    start_unreadable: 'conflict',
    not_permitted: 'forbidden',
    input_invalid: 'invalid',
  },
  described: {
    unknown:
      'No start receipt and no start request has this id, or the receipt has no such binding',
    conflict:
      'The start was admitted, skipped, retried or already withdrawn, was refused and stops its item, is being prepared, or does not read',
    forbidden: 'Only the operator side or an admin may withdraw a start',
    invalid: 'The request does not name one start',
  },
});

/**
 * A start withdrawn before it was prepared or once it was refused (`from`), which had captured no
 * source (`not_captured`); or a
 * withdrawn request, and what became of the source its launch captured: `released` (or it
 * captured none), `unreadable_launch` when its stored launch did not read so no source could be
 * found, or `left` with why its removal failed, so storage needs inspecting.
 */
const triggerWithdrawResultSchema = z.discriminatedUnion('source', [
  z.object({ requestId: z.string(), source: z.literal('released') }),
  z.object({ requestId: z.string(), source: z.literal('unreadable_launch') }),
  z.object({ requestId: z.string(), source: z.literal('left'), problem: z.string() }),
  z.object({
    receiptId: z.string(),
    bindingId: z.string(),
    source: z.literal('not_captured'),
    from: z.enum(['unprepared', 'refused']),
  }),
]);
export type TriggerWithdrawResult = z.infer<typeof triggerWithdrawResultSchema>;

/** Withdraw a start that has not run: unprepared, queued, or refused on no item (`withdrawStart`). */
const triggerWithdraw = repair(operatorDeclarations.triggerWithdraw, {
  input: z.strictObject({
    request: z
      .string()
      .min(1)
      .describe(
        'The start to withdraw: the receipt a start returns, or the queued request `trigger inspect` names'
      ),
    binding: z
      .string()
      .min(1)
      .optional()
      .describe(
        'The binding whose start to withdraw; needed only when a receipt has several that can be'
      ),
  }),
  result: triggerWithdrawResultSchema,
  refusals: {
    set: triggerWithdrawRefusals,
    codes: [
      'unknown_start',
      'not_queued',
      'stops_item',
      'preparing',
      'binding_required',
      'start_unreadable',
    ],
  },
  run: async (deps, input, actor, via) => {
    const { store } = deps.triggerRepairs;
    const act = await itemAct(store, actor, via);
    const withdrawn = await withdrawStart(store, act, input.request, input.binding);
    return 'code' in withdrawn
      ? triggerWithdrawRefusals.refuse(withdrawn)
      : { ok: true, result: withdrawn };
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

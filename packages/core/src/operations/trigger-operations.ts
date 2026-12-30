/**
 * The trigger operations: `archon trigger retry`, which starts a refused binding start again
 * (by its receipt), or every message of an attention entry, or finishes a hand-off trigger files that did not read left incomplete (by
 * the stopped item's ref); and the repairs of a stuck start, `trigger withdraw` (a start that
 * has not run is dropped: unprepared, queued with its captured source, or refused on no item) and `trigger
 * recover-preparation` (a binding whose preparation owner stopped is pending again). Each is
 * the implementation of its declaration in `./operator-declarations`; the operator table
 * (`./operator-operations`) holds them, and every surface reaches them through it.
 *
 * Core records the retry (`retryRefusedStart`, `retrySameFault`, `retryHandOff`); starting what it wrote is the
 * surface's, as for the starts an answer's settlement writes: the CLI prepares it before the
 * operation reads it back, and a server's drain prepares it on its host.
 */
import {
  latestReceiptsCommand,
  refusalRetryCommand,
  retryCommand,
} from '@archon/workflows/trigger-commands';
import type { IWorkflowStore } from '@archon/workflows/store';
import { stoppedRunIdOfRef } from '@archon/workflows/attention-item-refs';
import { bindingRefusalSchema } from '@archon/workflows/schemas/binding-refusal';
import { z } from 'zod';
import type { MessageRetry } from '../workflows/kept-message-retry';
import type { HandOffFile } from '../workflows/retry-handoff';
import { startStateOf } from '../workflows/start-state';
import {
  withdrawSameFault,
  withdrawStart,
  type WithdrawStartStore,
} from '../workflows/withdraw-start';
import { attentionStartSchema } from './attention-operations';
import { itemAct } from './item-act';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema, notPermittedRefusals } from './run-authorization';
import {
  answerStart,
  startsOf,
  notBegunRefusalSchemas,
  startUnreadableRefusalSchema,
  notBegunRefusals,
  startUnreadableRefusals,
} from './start-read-back';
import { startRetrierText } from './start-retrier';
import {
  messageRetryNote,
  messageStartRoute,
  snapshotNote,
  type TriggerRetryDeps,
} from './trigger-retry';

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
  z.object({ code: z.literal('unknown_receipt'), message: z.string() }),
  z.object({ code: z.literal('not_refused'), message: z.string() }),
  z.object({
    code: z.literal('binding_required'),
    message: z.string(),
    refused: z.array(z.string()),
  }),
  z.object({ code: z.literal('not_retryable'), message: z.string() }),
  z.object({ code: z.literal('no_message_fault'), message: z.string() }),
  /** `receiptId` is the retry's receipt; `snapshot` and `bindingRevision` as in the result. */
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
  ...notBegunRefusalSchemas,
  z.object({ code: z.literal('not_grantable'), message: z.string() }),
  z.object({ code: z.literal('unknown_ref'), message: z.string() }),
  z.object({ code: z.literal('not_incomplete'), message: z.string() }),
  z.object({
    code: z.literal('not_handed_on'),
    message: z.string(),
    files: z.array(notHandedOnFileSchema),
  }),
  z.object({ code: z.literal('end_unreadable'), message: z.string() }),
  /** Only the operator side or an admin may retry a start: a refused start has no starter. */
  notPermittedRefusalSchema,
  inputInvalidRefusalSchema,
]);
export type TriggerRetryRefusal = z.infer<typeof triggerRetryRefusalSchema>;

export const triggerRetryRefusals = refusalSet({
  name: 'TriggerRetryRefusal',
  schema: triggerRetryRefusalSchema,
  byCode: {
    unknown_receipt: {
      kind: 'unknown',
      meaning: 'No receipt has this id.',
    },
    not_refused: {
      kind: 'conflict',
      meaning:
        'The receipt has no refused start left to retry, or the binding named is not a refused one that can be read.',
    },
    binding_required: {
      kind: 'invalid',
      meaning:
        'The receipt refused several starts. refused lists their bindings; name the one to retry as binding.',
    },
    not_retryable: {
      kind: 'conflict',
      meaning:
        'The refused start cannot be started again: neither it nor its message was kept, the message cannot be mapped now, or the trigger file that made it was removed or changed since. The message says what to do instead.',
    },
    no_message_fault: {
      kind: 'invalid',
      meaning:
        'sameFault was asked, but the binding refused no message for a fault attention groups messages by, so there are no others. Retry the receipt alone.',
    },
    refused_again: {
      kind: 'conflict',
      meaning:
        'The retry was recorded and refused again. reason gives the current cause; fix it, then retry the receipt receiptId names.',
    },
    ...notBegunRefusals,
    not_grantable: {
      kind: 'conflict',
      meaning:
        'grant was asked for a start that cannot be granted one more. Only a start refused at a start limit that still stops its item can be, once. Nothing was written; the message says why.',
    },
    unknown_ref: {
      kind: 'unknown',
      meaning: 'The ref is not the ref of a stopped item, or no run has the id in it.',
    },
    not_incomplete: {
      kind: 'conflict',
      meaning:
        "The run's stop lists no trigger file that could not be read, so there is no hand-off to finish.",
    },
    not_handed_on: {
      kind: 'conflict',
      meaning:
        "No listed trigger file could be handed on, and nothing was written. files says why for each: it still cannot be read, or it waits for the run's open asks.",
    },
    end_unreadable: {
      kind: 'conflict',
      meaning:
        "The run's end cannot be read again from its recorded workflow, so nothing was handed on. The message gives the cause.",
    },
    ...notPermittedRefusals,
  },
});

const { refuse } = triggerRetryRefusals;

/** The refused start a retry names, alone or as the newest of its entry's messages. */
const refusedTarget = {
  receipt: z
    .string()
    .min(1)
    .describe('The refused receipt, as the attention queue or the trigger list names it'),
  /** The refused binding to retry; needed only when the receipt refused several. */
  binding: z.string().min(1).optional(),
};

export const triggerRetryInputSchema = z.union(
  [
    z.strictObject({
      ...refusedTarget,
      grant: z
        .boolean()
        .optional()
        .describe(
          'Allow this start one more time past the start limit that refused it, recording who granted it; only for a refusal at a start limit that still stops its item, once per refusal'
        ),
    }),
    z.strictObject({
      ...refusedTarget,
      sameFault: z
        .literal(true)
        .describe(
          'Start every kept message its event binding refused for the same fault, up to this one, as attention lists them in one entry: each once, by the binding as it is now'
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
      'Name one refused start with receipt (and binding when it refused several), with grant or sameFault but not both, or one stopped item whose hand-off is incomplete with ref.',
  }
);

/**
 * A retry that was not refused again: its receipt, linked to the refused one (`retries`), and
 * where its start stands. `replay` when this start was already started again, by an earlier retry
 * or, for a restart, by a later restart of its run that is still open: `receiptId` is that one's. `snapshot` when the
 * start ran as recorded at binding revision `bindingRevision` (a fire, a schedule, a webhook
 * or a label): a fix to the binding since then is not in it (`snapshotNote` says how to run it). A message its source refused is mapped by the binding as it is now. A start a run caused is checked against its unchanged trigger file.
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
 * What a `sameFault` retry did with each message of the entry, oldest first. `started`: `retries`
 * is the message's refused receipt, `receiptId` the retry's, and `replay` says that a resend or
 * another retry had started it meanwhile. `notStarted`: the message's refused receipt, and why
 * its start does not run, never in words that may quote the message. Its `start` is set when one
 * was recorded, which attention may not list: the receipt that holds it now, and the CLI command
 * to go on with, which retries a refused one, prepares one that did not begin, and shows the
 * inputs of one skipped for good.
 */
const messagesRetryResultSchema = z.object({
  bindingId: z.string(),
  started: z.array(
    z.object({
      receiptId: z.string(),
      retries: z.string(),
      replay: z.boolean(),
      start: attentionStartSchema,
    })
  ),
  notStarted: z.array(
    z.object({
      receiptId: z.string(),
      reason: z.string(),
      start: z.object({ receiptId: z.string(), command: z.string() }).optional(),
    })
  ),
});
type MessagesRetryResult = z.infer<typeof messagesRetryResultSchema>;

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
  messagesRetryResultSchema,
  handOffRetryResultSchema,
]);
export type TriggerRetryResult = z.infer<typeof triggerRetryResultSchema>;
type HandOffRetryResult = z.infer<typeof handOffRetryResultSchema>;

const operation = operationOver<TriggerRetryDeps>();

/**
 * Start a refused binding start again, from the start it recorded or the message Archon kept, or
 * every kept message of one attention entry; or hand a stopped run's end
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
      'no_message_fault',
      'refused_again',
      'start_unreadable',
      'start_not_prepared',
      'not_grantable',
      'unknown_ref',
      'not_incomplete',
      'not_handed_on',
      'end_unreadable',
    ],
  },
  run: async (deps, input, actor, via) => {
    if ('ref' in input) return retryHandOffOf(deps, input.ref);
    if ('sameFault' in input) return retryMessagesOf(deps, input);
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
        const read = await answerStart(
          deps,
          deps.triggerRetry,
          result.receiptId,
          result.acceptance
        );
        if ('notBegun' in read) return refuse(read.notBegun);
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

/** The retry of every kept message in the entry `receipt` names, each start read back once started. */
async function retryMessagesOf(
  deps: TriggerRetryDeps,
  { receipt, binding }: { receipt: string; binding?: string }
) {
  const result = await deps.triggerRetry.retrySameFault(receipt, binding);
  if ('code' in result)
    switch (result.code) {
      case 'unknown_receipt':
        return refuse({ code: result.code, message: result.message });
      case 'unknown_binding':
        return refuse({ code: 'not_refused', message: result.message });
      case 'binding_required':
        return refuse({ code: result.code, message: result.message, refused: result.bindings });
      case 'no_message_fault':
        return refuse({
          code: result.code,
          message: `${result.message}, so it has no others to start. Retry it alone (on the CLI: ${retryCommand({ receipt, binding: result.bindingId })}).`,
        });
    }
  const { bindingId, messages } = result;
  if (messages.length === 0)
    return refuse({
      code: 'not_refused',
      message: `No message that binding ${bindingId} refused for this fault up to receipt ${receipt} is left to start: each was started, refused again or withdrawn. A message that still does not fit is in attention, which names its command (on the CLI: archon workflow attention). A message that fitted is a start of its own, and attention may not list it when that was refused: ${latestReceiptsCommand()} does, with the command that retries it.`,
    });
  const answer: MessagesRetryResult = { bindingId, started: [], notStarted: [] };
  for (const message of messages) {
    const read = await messageRead(deps, message, bindingId);
    if ('reason' in read) answer.notStarted.push(read);
    else answer.started.push(read);
  }
  return { ok: true as const, result: answer };
}

/** Where one retried message stands: its start, or why none runs, judged as the single retry's is. */
async function messageRead(
  deps: TriggerRetryDeps,
  message: MessageRetry,
  bindingId: string
): Promise<MessagesRetryResult['started'][number] | MessagesRetryResult['notStarted'][number]> {
  const { receiptId: retries } = message;
  if ('notStarted' in message) return { receiptId: retries, reason: message.notStarted };
  const { receiptId, replay, acceptance } = message.retried;
  const none = (reason: string, command?: string) => ({
    receiptId: retries,
    reason,
    ...(command === undefined ? {} : { start: { receiptId, command } }),
  });
  const read = await answerStart(deps, deps.triggerRetry, receiptId, acceptance);
  if ('notBegun' in read) {
    const { notBegun } = read;
    return notBegun.code === 'start_not_prepared'
      ? none(
          `its start is recorded but did not begin. ${startRetrierText(notBegun.retry)} The cause: ${notBegun.reason}`,
          notBegun.retry.command
        )
      : none(notBegun.message);
  }
  const state = startStateOf(read.inspected, bindingId);
  switch (state.status) {
    case 'refused': {
      const { reason, refusal } = state.refused;
      // One that still does not fit is in attention, whose entry names one command for them all.
      return refusal?.fault === undefined
        ? none(
            `its start was refused. ${messageRetryNote()} The cause: ${reason}`,
            refusalRetryCommand({ receipt: receiptId, binding: bindingId }, refusal)
          )
        : none(reason);
    }
    case 'unmatched':
      return none(state.reason ?? 'its binding matched nothing to start');
    case 'withdrawn':
      return none('its start was withdrawn');
    case 'skipped':
      return none(
        `its resource was full and its binding says \`overlap: skip\`, so its start is gone for good: neither attention nor the same message sent again brings it back. To run it, ${messageStartRoute()}`,
        `archon trigger inspect ${receiptId}`
      );
    case 'unreadable':
      return none(state.error);
    case 'pending':
    case 'queued':
    case 'admitted':
      return { receiptId, retries, replay, start: read.start };
  }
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
  z.object({ code: z.literal('unknown_start'), message: z.string() }),
  z.object({ code: z.literal('not_queued'), message: z.string() }),
  z.object({ code: z.literal('stops_item'), message: z.string() }),
  z.object({ code: z.literal('preparing'), message: z.string() }),
  z.object({ code: z.literal('no_message_fault'), message: z.string() }),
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
  byCode: {
    unknown_start: {
      kind: 'unknown',
      meaning:
        'No start receipt and no start request has this id, or the receipt has no such binding.',
    },
    not_queued: {
      kind: 'conflict',
      meaning:
        'Nothing is left to withdraw under this id. The message says where the start stands.',
    },
    stops_item: {
      kind: 'conflict',
      meaning:
        'The start was refused and stops its item, so it was not withdrawn. Retry it, or end the item. The message says how, and when the start cannot be retried.',
    },
    preparing: {
      kind: 'conflict',
      meaning:
        'A process is preparing the start, or took it during the withdrawal, so nothing was withdrawn. The message says what to do.',
    },
    binding_required: {
      kind: 'invalid',
      meaning:
        'The receipt has several starts a withdrawal could be for. bindings lists them; name one as binding.',
    },
    no_message_fault: {
      kind: 'invalid',
      meaning:
        'sameFault was given, but the receipt holds no message on no item that its binding refused for a named fault, so nothing was withdrawn. Withdraw its start without sameFault.',
    },
    ...startUnreadableRefusals,
    ...notPermittedRefusals,
  },
});

/**
 * A start withdrawn before it was prepared or once it was refused (`from`), which had captured no
 * source (`not_captured`), with how many `messages` were withdrawn when `sameFault` asked for all
 * that share its fault; or a withdrawn request, and what became of the source its launch captured: `released` (or it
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
    messages: z.number().int().positive().optional(),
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
    sameFault: z
      .literal(true)
      .optional()
      .describe(
        'Withdraw every message its event binding refused for the same fault, up to this one, as attention lists them in one entry'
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
      'no_message_fault',
    ],
  },
  run: async (deps, input, actor, via) => {
    const { store } = deps.triggerRepairs;
    const act = await itemAct(store, actor, via);
    const withdrawn = await (input.sameFault ? withdrawSameFault : withdrawStart)(
      store,
      act,
      input.request,
      input.binding
    );
    return 'code' in withdrawn
      ? triggerWithdrawRefusals.refuse(withdrawn)
      : { ok: true, result: withdrawn };
  },
});

const triggerRecoverPreparationRefusalSchema = z.discriminatedUnion('code', [
  z.object({ code: z.literal('owner_changed'), message: z.string() }),
  /** Only the operator side or an admin may recover a preparation: a stuck start has no starter. */
  notPermittedRefusalSchema,
  inputInvalidRefusalSchema,
]);

const triggerRecoverPreparationRefusals = refusalSet({
  name: 'TriggerRecoverPreparationRefusal',
  schema: triggerRecoverPreparationRefusalSchema,
  byCode: {
    owner_changed: {
      kind: 'conflict',
      meaning:
        'The binding is not being prepared under the owner named, so nothing was reset. Read the receipt again for who prepares it now.',
    },
    ...notPermittedRefusals,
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

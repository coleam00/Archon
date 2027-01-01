/**
 * The operations on one start (`archon start`): `startRetry`, which starts a refused one again, or
 * every message of its attention entry; `startWithdraw`, which drops one that has not run
 * (unprepared, queued with its captured source, or refused on no item); and
 * `startRecoverPreparation`, which returns one whose preparation owner stopped to pending. Each
 * takes the start by its id, or by its receipt's with the binding when that made several
 * (`startTarget`), and is the implementation of its declaration in `./operator-declarations`; the
 * operator table (`./operator-operations`) holds them, and every surface reaches them through it.
 *
 * Core records the retry (`retryRefusedStart`, `retrySameFault`); starting what it wrote is the
 * surface's, as for the starts an answer's settlement writes: the CLI prepares it before the
 * operation reads it back, and a server's drain prepares it on its host.
 */
import { recordedStart } from '@archon/workflows/recorded-starts';
import {
  inspectStartCommand,
  refusalRetryCommand,
  replacedStartText,
  retryStartCommand,
  startText,
} from '@archon/workflows/start-commands';
import { latestReceiptsCommand } from '@archon/workflows/trigger-commands';
import type { IWorkflowStore } from '@archon/workflows/store';
import { bindingRefusalSchema } from '@archon/workflows/schemas/binding-refusal';
import { startIdSchema } from '@archon/workflows/schemas/start-id';
import { z } from 'zod';
import type { MessageRetry } from '../workflows/kept-message-retry';
import { listedBindings } from '../workflows/refused-message-entry';
import { startStateOf, type StartTarget, startTarget } from '../workflows/start-state';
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
  type StartRetryDeps,
} from './start-retry';

export const startRetryRefusalSchema = z.discriminatedUnion('code', [
  z.object({ code: z.literal('unknown_start'), message: z.string() }),
  z.object({ code: z.literal('not_refused'), message: z.string() }),
  z.object({
    code: z.literal('binding_required'),
    message: z.string(),
    refused: z.array(z.string()),
  }),
  z.object({ code: z.literal('not_retryable'), message: z.string() }),
  z.object({ code: z.literal('no_message_fault'), message: z.string() }),
  /** `startId` and `receiptId` are the retry's; `snapshot` and `bindingRevision` as in the result. */
  z.object({
    code: z.literal('refused_again'),
    message: z.string(),
    startId: startIdSchema,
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
  /** Only the operator side or an admin may retry a start: a refused start has no starter. */
  notPermittedRefusalSchema,
  inputInvalidRefusalSchema,
]);
export type StartRetryRefusal = z.infer<typeof startRetryRefusalSchema>;

export const startRetryRefusals = refusalSet({
  name: 'StartRetryRefusal',
  schema: startRetryRefusalSchema,
  byCode: {
    unknown_start: {
      kind: 'unknown',
      meaning: 'No start and no receipt has this id.',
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
        'sameFault was asked, but the binding refused no message for a fault attention groups messages by, so there are no others. Retry the start alone.',
    },
    refused_again: {
      kind: 'conflict',
      meaning:
        'The retry was recorded and refused again. reason gives the current cause; fix it, then retry the start startId names.',
    },
    ...notBegunRefusals,
    not_grantable: {
      kind: 'conflict',
      meaning:
        'grant was asked for a start that cannot be granted one more. Only a start refused at a start limit that still stops its item can be, once. Nothing was written; the message says why.',
    },
    ...notPermittedRefusals,
  },
});

const { refuse } = startRetryRefusals;

/** The refused start a retry names, alone or as the newest of its entry's messages. */
const refusedTarget = {
  start: z
    .string()
    .min(1)
    .describe('The refused start, by the id attention or the trigger list gives, or its receipt'),
  binding: z
    .string()
    .min(1)
    .optional()
    .describe(
      'The refused binding to start again; needed only when start is a receipt that refused several'
    ),
};

export const startRetryInputSchema = z.union(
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
  ],
  {
    error:
      'Name one refused start with start (and binding when it is a receipt that refused several), with grant or sameFault but not both.',
  }
);

/**
 * A retry that was not refused again: its receipt, linked to the refused one (`retries`), and
 * where its start stands. `replay` when this start was already started again, by an earlier retry
 * or, for a restart, by a later restart of its run that is still open: `startId` and `receiptId` are that one's. `retriesStartId` is the refused start's. `snapshot` when the
 * start ran as recorded at binding revision `bindingRevision` (a fire, a schedule, a webhook
 * or a label): a fix to the binding since then is not in it (`snapshotNote` says how to run it). A message its source refused is mapped by the binding as it is now. A start a run caused is checked against its unchanged trigger file.
 */
const oneRetryResultSchema = z.object({
  startId: startIdSchema,
  receiptId: z.string(),
  retries: z.string(),
  retriesStartId: startIdSchema,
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
 * is the message's refused receipt, `startId` and `receiptId` the retry's, and `replay` says that a resend or
 * another retry had started it meanwhile. `notStarted`: the message's refused start, and why
 * its start does not run, never in words that may quote the message. Its `start` is set when one
 * was recorded, which attention may not list: the start that holds it now, and the CLI command
 * to go on with, which retries a refused one, prepares one that did not begin, and shows the
 * inputs of one skipped for good.
 */
const messagesRetryResultSchema = z.object({
  bindingId: z.string(),
  started: z.array(
    z.object({
      startId: startIdSchema,
      receiptId: z.string(),
      retries: z.string(),
      replay: z.boolean(),
      start: attentionStartSchema,
    })
  ),
  notStarted: z.array(
    z.object({
      startId: startIdSchema,
      receiptId: z.string(),
      reason: z.string(),
      start: z
        .object({ startId: startIdSchema, receiptId: z.string(), command: z.string() })
        .optional(),
    })
  ),
});
type MessagesRetryResult = z.infer<typeof messagesRetryResultSchema>;

export const startRetryResultSchema = z.union([oneRetryResultSchema, messagesRetryResultSchema]);
export type StartRetryResult = z.infer<typeof startRetryResultSchema>;

const operation = operationOver<StartRetryDeps>();

/**
 * Start a refused binding start again, from the start it recorded or the message Archon kept, or
 * every kept message of one attention entry.
 */
const startRetry = operation(operatorDeclarations.startRetry, {
  input: startRetryInputSchema,
  result: startRetryResultSchema,
  refusals: {
    set: startRetryRefusals,
    codes: [
      'unknown_start',
      'not_refused',
      'binding_required',
      'not_retryable',
      'no_message_fault',
      'refused_again',
      'start_unreadable',
      'start_not_prepared',
      'not_grantable',
      'input_invalid',
    ],
  },
  run: async (deps, input, actor, via) => {
    const target = await startTarget(deps.startRetry, input.start, input.binding);
    if ('code' in target) return refuse(target);
    if ('sameFault' in input) return retryMessagesOf(deps, target);
    const result = await deps.startRetry.retry(
      target.receiptId,
      target.bindingId,
      input.grant === true ? await itemAct(deps.startRetry, actor, via) : undefined
    );
    switch (result.kind) {
      case 'unknown_start':
      case 'not_refused':
      case 'not_retryable':
      case 'not_grantable':
        return refuse({ code: result.kind, message: result.message });
      case 'binding_required':
        return refuse({ code: result.kind, message: result.message, refused: result.refused });
      case 'retried': {
        // The retry's start, as its receipt reads once the surface started it.
        const read = await answerStart(deps, deps.startRetry, result.receiptId, result.acceptance);
        if ('notBegun' in read) return refuse(read.notBegun);
        const { startId, start, refused: refusedAgain } = read;
        if (refusedAgain !== undefined)
          return refuse({
            code: 'refused_again',
            // The cause comes last, so nothing is appended to text that may end in its own period.
            message: `The retry was refused again. Fix the cause, then retry it with ${refusalRetryCommand({ startId, receiptId: result.receiptId }, refusedAgain.refusal)}.${result.snapshot ? ` ${snapshotNote({ ...result, startId })}` : ''} The cause: ${refusedAgain.reason}`,
            startId,
            receiptId: result.receiptId,
            replay: result.replay,
            ...refusedAgain,
            bindingRevision: result.bindingRevision,
            snapshot: result.snapshot,
          });
        return {
          ok: true,
          result: {
            startId,
            receiptId: result.receiptId,
            retries: target.receiptId,
            retriesStartId: await startIdIn(deps, target.receiptId, result.bindingId),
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

/** The id of the start binding `bindingId` of receipt `receiptId` made. */
async function startIdIn(
  deps: StartRetryDeps,
  receiptId: string,
  bindingId: string
): Promise<string | null> {
  const receipt = await deps.startRetry.getStartReceipt(receiptId);
  return recordedStart(receipt, receiptId, bindingId).startId;
}

/** The retry of every kept message in the entry `target` names, each start read back once started. */
async function retryMessagesOf(deps: StartRetryDeps, target: StartTarget) {
  const { receiptId } = target;
  const result = await deps.startRetry.retrySameFault(receiptId, target.bindingId);
  if ('code' in result)
    switch (result.code) {
      case 'unknown_start':
        return refuse({ code: result.code, message: result.message });
      case 'unknown_binding':
        return refuse({ code: 'not_refused', message: result.message });
      case 'binding_required':
        return refuse({ code: result.code, message: result.message, refused: result.bindings });
      case 'no_message_fault':
        return refuse({
          code: result.code,
          message: `${result.message}, so it has no others to start. Retry it alone (on the CLI: ${retryStartCommand({ ...target, bindingId: result.bindingId })}).`,
        });
    }
  const { bindingId, messages } = result;
  if (messages.length === 0)
    return refuse({
      code: 'not_refused',
      message: `No message that binding ${bindingId} refused for this fault up to ${startText(target)} is left to start: each was started, refused again or withdrawn. A message that still does not fit is in attention, which names its command (on the CLI: archon workflow attention). A message that fitted is a start of its own, and attention may not list it when that was refused: ${latestReceiptsCommand()} does, with the command that retries it.`,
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
  deps: StartRetryDeps,
  message: MessageRetry,
  bindingId: string
): Promise<MessagesRetryResult['started'][number] | MessagesRetryResult['notStarted'][number]> {
  const { startId: refusedId, receiptId: retries } = message;
  if ('notStarted' in message)
    return { startId: refusedId, receiptId: retries, reason: message.notStarted };
  const { receiptId, replay, acceptance } = message.retried;
  const read = await answerStart(deps, deps.startRetry, receiptId, acceptance);
  const { startId } = 'notBegun' in read ? read.notBegun : read;
  const none = (reason: string, command?: string) => ({
    startId: refusedId,
    receiptId: retries,
    reason,
    ...(command === undefined ? {} : { start: { startId, receiptId, command } }),
  });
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
            refusalRetryCommand({ startId, receiptId, bindingId }, refusal)
          )
        : none(reason);
    }
    case 'unmatched':
      return none(state.reason ?? 'its binding matched nothing to start');
    case 'withdrawn':
      return none('its start was withdrawn');
    case 'replaced':
      return none(`its start ${replacedStartText(state.by)}`);
    case 'skipped':
      return none(
        `its resource was full and its binding says \`overlap: skip\`, so its start is gone for good: neither attention nor the same message sent again brings it back. To run it, ${messageStartRoute()}`,
        inspectStartCommand({ startId, receiptId })
      );
    case 'unreadable':
      return none(state.error);
    case 'pending':
    case 'queued':
    case 'admitted':
      return { startId, receiptId, retries, replay, start: read.start };
  }
}

/** What the repairs of a stuck start write. */
export interface StartRepairDeps {
  startRepairs: {
    store: WithdrawStartStore &
      Pick<IWorkflowStore, 'resetStartBindingPreparation' | 'getWorkflowRun'>;
  };
}

const repair = operationOver<StartRepairDeps>();

const startWithdrawRefusalSchema = z.discriminatedUnion('code', [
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

const startWithdrawRefusals = refusalSet({
  name: 'StartWithdrawRefusal',
  schema: startWithdrawRefusalSchema,
  byCode: {
    unknown_start: {
      kind: 'unknown',
      meaning: 'No start and no start receipt has this id, or the receipt has no such binding.',
    },
    not_queued: {
      kind: 'conflict',
      meaning:
        'Nothing is left to withdraw under this id. The message says where the start stands.',
    },
    stops_item: {
      kind: 'conflict',
      meaning:
        'The start was refused and stops its item, with no later run there, so it was not withdrawn. Retry it, or end the item. The message says how, and when the start cannot be retried.',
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
        'sameFault was given, but the start is no message on no item that its binding refused for a named fault, so nothing was withdrawn. Withdraw it without sameFault.',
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
const startWithdrawResultSchema = z.discriminatedUnion('source', [
  z.object({ startId: z.string(), requestId: z.string(), source: z.literal('released') }),
  z.object({
    startId: z.string(),
    requestId: z.string(),
    source: z.literal('unreadable_launch'),
  }),
  z.object({
    startId: z.string(),
    requestId: z.string(),
    source: z.literal('left'),
    problem: z.string(),
  }),
  z.object({
    startId: startIdSchema,
    receiptId: z.string(),
    bindingId: z.string(),
    source: z.literal('not_captured'),
    from: z.enum(['unprepared', 'refused']),
    messages: z.number().int().positive().optional(),
  }),
]);
export type StartWithdrawResult = z.infer<typeof startWithdrawResultSchema>;

/** Withdraw a start that has not run: unprepared, queued, or refused and stopping no item (`withdrawStart`). */
const startWithdraw = repair(operatorDeclarations.startWithdraw, {
  input: z.strictObject({
    start: z
      .string()
      .min(1)
      .describe(
        'The start to withdraw, by the id its request returned or attention names, or its receipt'
      ),
    binding: z
      .string()
      .min(1)
      .optional()
      .describe(
        'The binding whose start to withdraw; needed only when start is a receipt that has several that can be'
      ),
    sameFault: z
      .literal(true)
      .optional()
      .describe(
        'Withdraw every message its event binding refused for the same fault, up to this one, as attention lists them in one entry'
      ),
  }),
  result: startWithdrawResultSchema,
  refusals: {
    set: startWithdrawRefusals,
    codes: [
      'unknown_start',
      'not_queued',
      'stops_item',
      'preparing',
      'binding_required',
      'start_unreadable',
      'no_message_fault',
      'input_invalid',
    ],
  },
  run: async (deps, input, actor, via) => {
    const { store } = deps.startRepairs;
    const act = await itemAct(store, actor, via);
    const withdrawn = await (input.sameFault ? withdrawSameFault : withdrawStart)(
      store,
      act,
      input.start,
      input.binding
    );
    return 'code' in withdrawn
      ? startWithdrawRefusals.refuse(withdrawn)
      : { ok: true, result: withdrawn };
  },
});

const startRecoverPreparationRefusalSchema = z.discriminatedUnion('code', [
  z.object({ code: z.literal('unknown_start'), message: z.string() }),
  z.object({
    code: z.literal('binding_required'),
    message: z.string(),
    bindings: z.array(z.string()),
  }),
  z.object({ code: z.literal('owner_changed'), message: z.string() }),
  /** Only the operator side or an admin may recover a preparation: a stuck start has no starter. */
  notPermittedRefusalSchema,
  inputInvalidRefusalSchema,
]);

const startRecoverPreparationRefusals = refusalSet({
  name: 'StartRecoverPreparationRefusal',
  schema: startRecoverPreparationRefusalSchema,
  byCode: {
    unknown_start: {
      kind: 'unknown',
      meaning: 'No start and no start receipt has this id.',
    },
    binding_required: {
      kind: 'invalid',
      meaning:
        'The receipt made several starts. bindings lists them; name the one stuck in preparation as binding.',
    },
    owner_changed: {
      kind: 'conflict',
      meaning:
        'The start is not being prepared under the owner named, so nothing was reset. Read the start again for who prepares it now.',
    },
    ...notPermittedRefusals,
  },
});

const startRecoverPreparationResultSchema = z.object({
  startId: startIdSchema,
  receiptId: z.string(),
  bindingId: z.string(),
});

/**
 * Put a binding whose preparation owner stopped back to pending, so its host's next drain
 * prepares it. `owner` is compared and set in one write: a binding another process claimed
 * since is left alone. `yes` is the caller's confirmation that the owner has stopped, which
 * nothing here can prove.
 */
const startRecoverPreparation = repair(operatorDeclarations.startRecoverPreparation, {
  input: z.strictObject({
    start: z.string().min(1).describe('The start stuck in preparation, by its id, or its receipt'),
    binding: z
      .string()
      .min(1)
      .optional()
      .describe(
        'The binding stuck in preparation; needed only when start is a receipt that made several'
      ),
    owner: z
      .string()
      .min(1)
      .describe(
        'The preparation owner the start records; nothing is reset once another process owns it'
      ),
    yes: z
      .literal(true, { error: 'Confirm the recorded owner process has stopped: yes' })
      .describe('Confirm the recorded owner process has stopped'),
  }),
  result: startRecoverPreparationResultSchema,
  refusals: {
    set: startRecoverPreparationRefusals,
    codes: ['unknown_start', 'binding_required', 'owner_changed', 'input_invalid'],
  },
  run: async (deps, input) => {
    const { store } = deps.startRepairs;
    const target = await startTarget(store, input.start, input.binding);
    if ('code' in target) return startRecoverPreparationRefusals.refuse(target);
    const receipt = await store.getStartReceipt(target.receiptId);
    if (receipt === null)
      return startRecoverPreparationRefusals.refuse({
        code: 'unknown_start',
        message: `No start and no start receipt has id ${input.start}.`,
      });
    const made = [...receipt.bindings, ...receipt.damagedBindings];
    const bindingId = target.bindingId ?? (made.length === 1 ? made[0]?.bindingId : undefined);
    if (bindingId === undefined)
      return startRecoverPreparationRefusals.refuse({
        code: 'binding_required',
        message: `Receipt ${receipt.id} made several starts; name one binding: ${listedBindings(made)}.`,
        bindings: made.map(binding => binding.bindingId),
      });
    const start = recordedStart(receipt, receipt.id, bindingId);
    const reset = await store.resetStartBindingPreparation({
      receiptId: receipt.id,
      bindingId,
      ownerId: input.owner,
    });
    if (!reset)
      return startRecoverPreparationRefusals.refuse({
        code: 'owner_changed',
        message: `Owner ${input.owner} is not preparing ${startText(start)}; nothing was reset. Read it again for who prepares it now (on the CLI: ${inspectStartCommand(start)}).`,
      });
    return { ok: true, result: start };
  },
});

/** The operations on one start; each is an entry on the operator table. */
export const startOperationEntries = {
  startRetry,
  startWithdraw,
  startRecoverPreparation,
} as const;

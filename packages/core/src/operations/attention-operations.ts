/**
 * The attention operations: read, answer, withdraw and label the item a ref names. Each is
 * the implementation of its declaration in `./operator-declarations` (name, CLI and HTTP
 * address): its input and result schemas, the attention refusals it can return, and `run`.
 * The operator table (`./operator-operations`) holds them, and every surface reaches them
 * through it.
 *
 * Each operation wraps the one implementation in `./attention-items`; none restates it.
 */
import {
  attentionQueueItemSchema,
  attentionQueueItemVariants,
} from '@archon/workflows/attention-queue';
import { CLI_WORKFLOW_SURFACE, spellWorkflowCommand } from '@archon/workflows/deps';
import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import {
  attentionLabelKeySchema,
  attentionLabelsSchema,
} from '@archon/workflows/schemas/wait-node';
import {
  sourceReceiptOutcomeSchema,
  startBindingPreparationStatusSchema,
  type SourceReceiptAcceptance,
} from '@archon/workflows/schemas/resource-start';
import { refusedStartRetryable } from '@archon/workflows/schemas/binding-refusal';
import { z } from 'zod';
import {
  answerAttentionItem,
  labelAttentionItem,
  readAttentionItem,
  takesNoAnswerItemSchema,
  type TakesNoAnswerItem,
  settledWithNothingStarted,
  withdrawAttentionItem,
  type AttentionItemAnswerResult,
  type AttentionItemDeps,
} from './attention-items';
import {
  inputInvalidRefusalSchema,
  operationOver,
  refusalSet,
  type OperationOutcome,
} from './operation';
import { operatorDeclarations } from './operator-declarations';
import { AttentionAnswerInvalidError, type AttentionAnswerRequest } from './workflow-operations';

const refSchema = z.string().min(1);
// Every input schema is strict: a key an operation does not take is refused as
// `input_invalid`, so a misspelt `text` never drops the text silently.

/** How an item that is no longer open closed, when the store says. */
export const attentionClosedAsSchema = z.enum(['answered', 'withdrawn', 'replaced', 'met']);

/**
 * Why an operation did not do what was asked. `message` is for whoever reads it; `code` and
 * the fields beside it are what a program branches on.
 */
export const attentionRefusalSchema = z.discriminatedUnion('code', [
  /** Nothing has this ref. */
  z.object({ code: z.literal('unknown_ref'), message: z.string() }),
  /**
   * The caller may not act for the run behind the item: only whoever started it, or an
   * admin, may. Anyone reads the item; this refuses only an act on it.
   */
  z.object({ code: z.literal('not_permitted'), message: z.string() }),
  /** The run behind the item was deleted, so nobody may act on it. */
  z.object({ code: z.literal('run_deleted'), message: z.string() }),
  /** The item is no longer open. */
  z.object({
    code: z.literal('item_closed'),
    message: z.string(),
    closedAs: attentionClosedAsSchema.optional(),
  }),
  /** The pause the ref named is over; its run now asks something else, as `movedTo`. */
  z.object({ code: z.literal('item_moved'), message: z.string(), movedTo: refSchema }),
  /** The item is open but no answer moves it; `item` says what does. */
  z.object({
    code: z.literal('takes_no_answer'),
    message: z.string(),
    item: takesNoAnswerItemSchema,
  }),
  /** Only an ask, or the open waits a completed run left, can be withdrawn. */
  z.object({ code: z.literal('not_withdrawable'), message: z.string() }),
  /** Only an event wait takes a signal. */
  z.object({ code: z.literal('not_event_wait'), message: z.string() }),
  /**
   * Only an open `wait: attention` pause a run holds takes labels: not a gate, an ask a
   * completed run left, or a pause from before pause identities.
   */
  z.object({ code: z.literal('not_labelable'), message: z.string() }),
  /** The ask was answered differently; that answer stands. */
  z.object({ code: z.literal('already_answered'), message: z.string() }),
  /** The answer does not fit the item's form. Nothing was recorded. */
  z.object({ code: z.literal('answer_invalid'), message: z.string() }),
  inputInvalidRefusalSchema,
]);
export type AttentionRefusal = z.infer<typeof attentionRefusalSchema>;

/**
 * The attention refusals by kind: `unknown` when nothing has the ref, `forbidden` when the
 * caller may not act for the run behind the item, `conflict` when the item's state refuses
 * the request (it closed, moved, takes no answer or no labels, was answered, or its run was
 * deleted), `invalid` when the request itself does not fit the item.
 */
export const attentionRefusals = refusalSet({
  name: 'AttentionRefusal',
  schema: attentionRefusalSchema,
  kinds: {
    unknown_ref: 'unknown',
    not_permitted: 'forbidden',
    run_deleted: 'conflict',
    item_closed: 'conflict',
    item_moved: 'conflict',
    takes_no_answer: 'conflict',
    not_withdrawable: 'conflict',
    not_event_wait: 'invalid',
    not_labelable: 'conflict',
    already_answered: 'conflict',
    answer_invalid: 'invalid',
    input_invalid: 'invalid',
  },
  described: {
    invalid: 'The request does not fit the item',
    forbidden: 'The caller may not act for the run behind the item',
    unknown: 'Nothing has this ref',
    conflict:
      'The item closed, moved, takes no answer or no labels, was answered differently, or its run was deleted',
  },
});

const operation = operationOver<AttentionItemDeps>();
const { refuse } = attentionRefusals;

/** A close that changed the item: whether it settled its set, and the starts it wrote. */
async function closed(
  deps: AttentionItemDeps,
  result: { settled: boolean; startReceipts: readonly SourceReceiptAcceptance[] }
): Promise<{
  unchanged: false;
  settled: boolean;
  nothingStarted?: true;
  starts: AttentionStart[];
}> {
  return {
    unchanged: false,
    settled: result.settled,
    ...(settledWithNothingStarted(result) ? { nothingStarted: true as const } : {}),
    starts: await startsOf(deps, result.startReceipts),
  };
}

export function unknownRef(ref: string) {
  return refuse({ code: 'unknown_ref', message: `Nothing has ref '${ref}'.` });
}

function runDeleted(ref: string) {
  return refuse({
    code: 'run_deleted',
    message: `The run behind item '${ref}' was deleted, so nobody can act on it.`,
  });
}

export function notPermitted(ref: string, reason: string) {
  return refuse({
    code: 'not_permitted',
    message: `You may not act on item '${ref}': ${reason}`,
  });
}

export function itemClosed(
  ref: string,
  closedAs: z.infer<typeof attentionClosedAsSchema> | undefined
) {
  return refuse({
    code: 'item_closed',
    message:
      closedAs === undefined
        ? `Item '${ref}' is no longer open.`
        : `Item '${ref}' is no longer open: it was ${closedAs}.`,
    ...(closedAs === undefined ? {} : { closedAs }),
  });
}

function takesNoAnswerRefusal(ref: string, item: TakesNoAnswerItem) {
  return refuse({
    code: 'takes_no_answer',
    message: `Item '${ref}' (${item.kind}) takes no answer.`,
    item,
  });
}

export function itemMoved(ref: string, movedTo: string) {
  return refuse({
    code: 'item_moved',
    message: `Item '${ref}' is over; its run now asks something else, as '${movedTo}'.`,
    movedTo,
  });
}

export const getAttentionItemInputSchema = z.strictObject({ ref: refSchema });
export const getAttentionItemResultSchema = z.object({ item: attentionQueueItemSchema });

/** Read the open item a ref names. */
const get = operation(operatorDeclarations.get, {
  input: getAttentionItemInputSchema,
  result: getAttentionItemResultSchema,
  refusals: { set: attentionRefusals, codes: ['unknown_ref', 'item_closed', 'item_moved'] },
  run: async (deps, { ref }) => {
    const read = await readAttentionItem(deps, ref);
    switch (read.kind) {
      case 'found':
        return {
          ok: true,
          result: { item: read.item },
        };
      case 'unknown':
        return unknownRef(ref);
      case 'none':
        return itemClosed(ref, read.closedAs);
      case 'moved':
        return itemMoved(ref, read.item.ref);
    }
  },
});

export const answerAttentionItemInputSchema = z
  .strictObject({
    ref: refSchema,
    /** The option ids to choose: one, except at a multi_select item. */
    choose: z.array(z.string().min(1)).optional(),
    /** Accept the item's recommendation instead of choosing. */
    recommended: z.literal(true).optional(),
    text: z.string().optional(),
  })
  .refine(body => !(body.recommended === true && (body.choose?.length ?? 0) > 0), {
    message: 'Use choose or recommended, not both',
  });
export type AnswerAttentionItemInput = z.infer<typeof answerAttentionItemInputSchema>;

/**
 * A start the close that settled a set wrote: its receipt, whether a binding matched (or
 * why not), and where each matched binding's preparation stood when the close returned.
 * The process that wrote it may already have prepared it, as the CLI does; a server
 * prepares only the starts on its trigger host, so a start on another host is `pending`
 * until that host drains. `unread` holds the error when the start was written but where it
 * stands could not be read back; the close stands either way.
 */
export const attentionStartSchema = z.object({
  receiptId: z.string(),
  outcome: sourceReceiptOutcomeSchema,
  reason: z.string().optional(),
  bindings: z.array(
    z.object({
      bindingId: z.string(),
      hostId: z.string().nullable(),
      workflow: z.string().nullable(),
      status: startBindingPreparationStatusSchema,
      error: z.string().nullable(),
      /**
       * `archon trigger retry` can start it again: it was refused and recorded its start
       * (`refusedStartRetryable`).
       */
      retryable: z.boolean(),
    })
  ),
  unread: z.string().optional(),
});
export type AttentionStart = z.infer<typeof attentionStartSchema>;

/** Where each binding of a start stands, as its receipt reads now. */
export function startBindingsOf(inspected: StartReceiptInspection): AttentionStart['bindings'] {
  return inspected.bindings.map(binding => ({
    bindingId: binding.bindingId,
    hostId: binding.hostId,
    workflow: binding.intent?.launch.workflowName ?? null,
    status: binding.status,
    error: binding.error,
    retryable:
      binding.status === 'rejected' && refusedStartRetryable(binding.intent, binding.refusal),
  }));
}

/**
 * Each start a settlement wrote, read back once the close returned: a refused one too, so its
 * bindings say whether a retry applies.
 */
async function startsOf(
  deps: AttentionItemDeps,
  receipts: readonly SourceReceiptAcceptance[]
): Promise<AttentionStart[]> {
  return Promise.all(
    receipts.map(async (accepted): Promise<AttentionStart> => {
      const start = {
        receiptId: accepted.receipt.id,
        outcome: accepted.outcome,
        ...(accepted.reason === undefined ? {} : { reason: accepted.reason }),
      };
      try {
        const inspected = await deps.queue.store.getStartReceipt(accepted.receipt.id);
        if (inspected === null) return { ...start, bindings: [], unread: 'the receipt is gone' };
        return { ...start, bindings: startBindingsOf(inspected) };
      } catch (error) {
        return { ...start, bindings: [], unread: (error as Error).message };
      }
    })
  );
}

/**
 * What a close of an ask (or of a run's waits) did. `unchanged` when it already was so;
 * `settled` when it closed the last open ask of its set, `starts` what that settlement wrote,
 * and `nothingStarted` when it wrote none.
 */
const closeFields = {
  ref: refSchema,
  unchanged: z.boolean(),
  settled: z.boolean().optional(),
  nothingStarted: z.literal(true).optional(),
  starts: z.array(attentionStartSchema),
};

/**
 * An answer's result, by what it answered. `ask`: an ask a completed run left, with what
 * its close did. `run`: the pause a run holds, named by `runId`, with `cancelled` (a gate
 * rejected with no rework path) and `continues` (a continuation host continues it). When
 * neither holds, nothing continues the run until the operator does: `resumeCommand` is the
 * CLI command that does, which every surface prints as it is. `item` is the item answered,
 * as it was read.
 */
export const answerAttentionItemResultSchema = z.discriminatedUnion('answered', [
  z.object({
    ...closeFields,
    answered: z.literal('ask'),
    action: z.literal('answer'),
    item: attentionQueueItemVariants.attention,
  }),
  z.object({
    ref: refSchema,
    answered: z.literal('run'),
    action: z.literal('answer'),
    item: z.discriminatedUnion('kind', [
      attentionQueueItemVariants.attention,
      attentionQueueItemVariants.awaiting_response,
    ]),
    runId: z.string(),
    continues: z.boolean(),
    cancelled: z.boolean(),
    resumeCommand: z.string().optional(),
    /** What the cancellation of a rejected gate could not clean up, when anything. */
    cleanupWarnings: z.array(z.string()).optional(),
  }),
]);
export type AnswerAttentionItemResult = z.infer<typeof answerAttentionItemResultSchema>;

function answerRequest(input: AnswerAttentionItemInput): AttentionAnswerRequest {
  const text = input.text === undefined ? {} : { text: input.text };
  return input.recommended === true
    ? { recommended: true, ...text }
    : { choose: input.choose ?? [], ...text };
}

const GATE_REFUSALS = {
  gate_has_no_recommendation: 'A gate has no recommendation. Choose one decision.',
  gate_takes_one_decision: 'A gate takes exactly one decision.',
} as const;

const ANSWER_REFUSALS = [
  'unknown_ref',
  'item_closed',
  'item_moved',
  'takes_no_answer',
  'not_permitted',
  'run_deleted',
  'already_answered',
  'answer_invalid',
] as const;

async function answerOutcome(
  deps: AttentionItemDeps,
  ref: string,
  result: AttentionItemAnswerResult
): Promise<
  OperationOutcome<
    AnswerAttentionItemResult,
    Extract<AttentionRefusal, { code: (typeof ANSWER_REFUSALS)[number] }>
  >
> {
  const base = { ref, action: 'answer' as const };
  switch (result.kind) {
    case 'ask_answered':
      return {
        ok: true,
        result: { ...base, answered: 'ask', item: result.item, ...(await closed(deps, result)) },
      };
    case 'unchanged':
      return {
        ok: true,
        result: { ...base, answered: 'ask', item: result.item, unchanged: true, starts: [] },
      };
    case 'answered':
      return {
        ok: true,
        result: {
          ...base,
          answered: 'run',
          item: result.item,
          runId: result.item.run.id,
          continues: result.continues,
          cancelled: result.cancelled,
          ...(result.cleanupWarnings !== undefined
            ? { cleanupWarnings: result.cleanupWarnings }
            : {}),
          ...(result.continues || result.cancelled
            ? {}
            : {
                resumeCommand: spellWorkflowCommand(
                  CLI_WORKFLOW_SURFACE,
                  `resume ${result.item.run.id}`
                ),
              }),
        },
      };
    case 'unknown':
      return unknownRef(ref);
    case 'none':
      return itemClosed(ref, result.closedAs);
    case 'moved':
      return itemMoved(ref, result.item.ref);
    case 'takes_no_answer':
      return takesNoAnswerRefusal(ref, result.item);
    case 'not_permitted':
      return notPermitted(ref, result.reason);
    case 'run_deleted':
      return runDeleted(ref);
    case 'refused':
      return result.reason === 'already_answered'
        ? refuse({
            code: 'already_answered',
            message: `Item '${ref}' was already answered differently; that answer stands.`,
          })
        : refuse({ code: 'answer_invalid', message: GATE_REFUSALS[result.reason] });
  }
}

/** Answer the item a ref names, pinned to the pause the ref was handed out at. */
const answer = operation(operatorDeclarations.answer, {
  input: answerAttentionItemInputSchema,
  result: answerAttentionItemResultSchema,
  refusals: { set: attentionRefusals, codes: ANSWER_REFUSALS },
  run: async (deps, input, actor, via) => {
    try {
      return await answerOutcome(
        deps,
        input.ref,
        await answerAttentionItem(deps, input.ref, answerRequest(input), actor, via)
      );
    } catch (error) {
      // Covers RecommendationRefusedError and a gate decision the gate does not declare.
      if (error instanceof AttentionAnswerInvalidError)
        return refuse({ code: 'answer_invalid', message: error.message });
      throw error;
    }
  },
});

export const withdrawAttentionItemInputSchema = z.strictObject({ ref: refSchema });

/** A withdrawal's result: `unchanged` when it was already withdrawn. */
export const withdrawAttentionItemResultSchema = z.object({
  ...closeFields,
  action: z.literal('withdraw'),
  /** The ask, or the run's waits, as they were read. */
  item: attentionQueueItemSchema,
});

/** Withdraw an ask, or the open waits a completed run left: they close unanswered. */
const withdraw = operation(operatorDeclarations.withdraw, {
  input: withdrawAttentionItemInputSchema,
  result: withdrawAttentionItemResultSchema,
  refusals: {
    set: attentionRefusals,
    codes: [
      'unknown_ref',
      'item_closed',
      'item_moved',
      'takes_no_answer',
      'not_permitted',
      'run_deleted',
      'not_withdrawable',
    ],
  },
  run: async (deps, { ref }, actor, via) => {
    const result = await withdrawAttentionItem(deps, ref, actor, via);
    const base = { ref, action: 'withdraw' as const };
    switch (result.kind) {
      case 'withdrawn':
        return {
          ok: true,
          result: { ...base, item: result.item, ...(await closed(deps, result)) },
        };
      case 'unchanged':
        return { ok: true, result: { ...base, item: result.item, unchanged: true, starts: [] } };
      case 'unknown':
        return unknownRef(ref);
      case 'none':
        return itemClosed(ref, undefined);
      case 'takes_no_answer':
        return takesNoAnswerRefusal(ref, result.item);
      case 'not_permitted':
        return notPermitted(ref, result.reason);
      case 'run_deleted':
        return runDeleted(ref);
      case 'moved':
        return itemMoved(ref, result.item.ref);
      case 'not_an_ask':
        return refuse({
          code: 'not_withdrawable',
          message: `Item '${ref}' cannot be withdrawn: only an ask, or the open waits, a completed run left can be.`,
        });
      case 'refused':
        return itemClosed(ref, result.closedAs);
    }
  },
});

export const labelAttentionItemInputSchema = z
  .strictObject({
    ref: refSchema,
    /** The labels to set, each replacing any value the key had. */
    set: attentionLabelsSchema.optional(),
    /** The label keys to remove. */
    unset: z.array(attentionLabelKeySchema).optional(),
  })
  .refine(body => Object.keys(body.set ?? {}).length > 0 || (body.unset?.length ?? 0) > 0, {
    message: 'A label write needs at least one key to set or unset',
  })
  .superRefine((body, ctx) => {
    for (const key of body.unset ?? [])
      if (body.set !== undefined && Object.hasOwn(body.set, key))
        ctx.addIssue({ code: 'custom', message: `Label '${key}' is both set and unset` });
  });

/** A label write's result: the wait's labels after it, and the revision it produced. */
export const labelAttentionItemResultSchema = z.object({
  ref: refSchema,
  action: z.literal('label'),
  runId: z.string(),
  revision: z.number().int().positive(),
  labels: attentionLabelsSchema,
});

const NOT_LABELABLE = {
  gate: 'is a gate; only attention waits carry labels.',
  ask: "is an ask a completed run left; only a paused run's attention wait carries labels.",
  no_pause_identity: 'paused before pause identities existed; it takes no labels.',
} as const;

/** Set and remove labels on the attention wait a ref names. */
const label = operation(operatorDeclarations.label, {
  input: labelAttentionItemInputSchema,
  result: labelAttentionItemResultSchema,
  refusals: {
    set: attentionRefusals,
    codes: [
      'unknown_ref',
      'item_closed',
      'item_moved',
      'takes_no_answer',
      'not_labelable',
      'not_permitted',
      'run_deleted',
    ],
  },
  run: async (deps, { ref, set = {}, unset = [] }, actor, via) => {
    const result = await labelAttentionItem(deps, ref, { set, unset }, actor, via);
    switch (result.kind) {
      case 'labeled':
        return {
          ok: true,
          result: {
            ref,
            action: 'label' as const,
            runId: result.runId,
            revision: result.revision,
            labels: result.labels,
          },
        };
      case 'unknown':
        return unknownRef(ref);
      case 'none':
        return itemClosed(ref, undefined);
      case 'moved':
        return itemMoved(ref, result.item.ref);
      case 'takes_no_answer':
        return takesNoAnswerRefusal(ref, result.item);
      case 'not_labelable':
        return refuse({
          code: 'not_labelable',
          message: `Item '${ref}' ${NOT_LABELABLE[result.why]}`,
        });
      case 'not_permitted':
        return notPermitted(ref, result.reason);
      case 'run_deleted':
        return runDeleted(ref);
    }
  },
});

/** The attention operations; each is an entry on the operator table. */
export const attentionOperationEntries = { get, answer, withdraw, label } as const;

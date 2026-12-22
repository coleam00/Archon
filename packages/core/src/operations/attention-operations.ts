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
  readAttentionList,
  type AttentionQueueSource,
} from '@archon/workflows/attention-queue';
import { attentionDegradedSchema } from '@archon/workflows/schemas/attention-degraded';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import {
  attentionLabelKeySchema,
  attentionLabelsSchema,
} from '@archon/workflows/schemas/wait-node';
import {
  resourceStartDispositionSchema,
  sourceReceiptOutcomeSchema,
  startBindingPreparationStatusSchema,
  type SourceReceiptAcceptance,
} from '@archon/workflows/schemas/resource-start';
import {
  bindingRefusalSchema,
  refusedBindingRetryable,
} from '@archon/workflows/schemas/binding-refusal';
import type { AttentionQueueScope } from '@archon/workflows/attention-query';
import {
  attentionClaimSchema,
  claimText,
  type AttentionClaim,
} from '@archon/workflows/schemas/attention-claim';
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
import { notPermittedRefusalSchema } from './run-authorization';
import {
  decodeFeedCursor,
  encodeFeedCursor,
  feedCursorKey,
  waitForAttentionChange,
} from './attention-feed-cursor';
import {
  projectAmbiguousRefusalSchema,
  projectTargetRefusalKinds,
  resolveTargetProject,
  unknownProjectRefusalSchema,
  type RunTargetDeps,
} from './run-target';
import { AttentionAnswerInvalidError, type AttentionAnswerRequest } from './workflow-operations';
import { DEFAULT_ATTENTION_POLL_INTERVAL_MS } from '../services/run-attention-watch';
import {
  answerContinuation,
  answerContinuationSchema,
  type AnswerDeps,
} from './answer-continuation';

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
  notPermittedRefusalSchema,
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
   * Only an open `wait: attention` pause a run holds takes labels, not an ask a completed
   * run left.
   */
  z.object({ code: z.literal('not_labelable'), message: z.string() }),
  /** The ask was answered differently; that answer stands. */
  z.object({ code: z.literal('already_answered'), message: z.string() }),
  /** Another operator holds the item until `claim.leaseEnds`; nothing was recorded. */
  z.object({ code: z.literal('claim_held'), message: z.string(), claim: attentionClaimSchema }),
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
    claim_held: 'conflict',
    answer_invalid: 'invalid',
    input_invalid: 'invalid',
  },
  described: {
    invalid: 'The request does not fit the item',
    forbidden: 'The caller may not act for the run behind the item',
    unknown: 'Nothing has this ref',
    conflict:
      'The item closed, moved, takes no answer or no labels, was answered differently, another operator holds it, or its run was deleted',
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
    starts: await startsOf(deps.queue.store.getStartReceipt, result.startReceipts),
  };
}

export function unknownRef(ref: string) {
  return refuse({ code: 'unknown_ref', message: `Nothing has ref '${ref}'.` });
}

export function runDeleted(ref: string) {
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

export function claimHeld(ref: string, claim: AttentionClaim) {
  return refuse({ code: 'claim_held', message: `Item '${ref}' is ${claimText(claim)}.`, claim });
}

export function takesNoAnswerRefusal(ref: string, item: TakesNoAnswerItem) {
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

export const getAttentionItemInputSchema = z.strictObject({
  ref: refSchema.describe('The open attention item to read, by the ref the attention queue lists'),
});
export const getAttentionItemResultSchema = z.object({ item: attentionQueueItemSchema });

/** Read the open item a ref names. */
const attentionGet = operation(operatorDeclarations.attentionGet, {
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
    choose: z
      .array(z.string().min(1))
      .optional()
      .describe(
        'The option ids to choose: one, or several at a multi_select item; omit for a message form'
      ),
    recommended: z
      .literal(true)
      .optional()
      .describe('Accept the option the item recommends, instead of choose'),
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
 * stands could not be read back, or a binding of it does not read, which is then not in
 * `bindings` and never runs until repaired; the close stands either way.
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
       * `archon trigger retry` can start it again: it was refused, recorded its start and no
       * retry has taken it on yet (`refusedBindingRetryable`).
       */
      retryable: z.boolean(),
      /** The refusal as the binding recorded it, or null; it decides which retry moves it on. */
      refusal: bindingRefusalSchema.nullable(),
      /**
       * What admission decided for a `complete` binding, as its start request reads now:
       * `admitted` with the run, `queued` or `skipped` with what it waits behind. Preparing a
       * start is not running it. Null before admission, and when the request was withdrawn
       * or does not read.
       */
      disposition: resourceStartDispositionSchema.nullable(),
    })
  ),
  unread: z.string().optional(),
});
export type AttentionStart = z.infer<typeof attentionStartSchema>;

/** Where each readable binding of a start stands, as its receipt reads now. */
export function startBindingsOf(inspected: StartReceiptInspection): AttentionStart['bindings'] {
  return inspected.bindings.map(binding => ({
    bindingId: binding.bindingId,
    hostId: binding.hostId,
    workflow: binding.intent?.launch.workflowName ?? null,
    status: binding.status,
    error: binding.error,
    retryable: refusedBindingRetryable(binding),
    refusal: binding.refusal ?? null,
    disposition: binding.disposition,
  }));
}

/** Why the bindings of a start that do not read do not, or undefined when each reads. */
export function unreadBindings({ damagedBindings }: StartReceiptInspection): string | undefined {
  return damagedBindings.length === 0
    ? undefined
    : damagedBindings.map(({ error }) => error).join('; ');
}

/**
 * Each start a settlement or a hand-off retry wrote, read back once it returned: a refused one
 * too, so its bindings say whether a retry applies. One that does not read says so (`unread`)
 * and leaves the others reported.
 */
export async function startsOf(
  getStartReceipt: IWorkflowStore['getStartReceipt'],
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
        const inspected = await getStartReceipt(accepted.receipt.id);
        if (inspected === null) return { ...start, bindings: [], unread: 'the receipt is gone' };
        const unread = unreadBindings(inspected);
        return {
          ...start,
          bindings: startBindingsOf(inspected),
          ...(unread === undefined ? {} : { unread }),
        };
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
 * its close did. `run`: the pause a run holds, named by `runId`, with who continues the run
 * (`continuation`). `item` is the item answered, as it was read.
 */
export const answerAttentionItemResultSchema = z.discriminatedUnion('answered', [
  z.object({
    ...closeFields,
    answered: z.literal('ask'),
    action: z.literal('answer'),
    item: attentionQueueItemVariants.ask,
  }),
  z.object({
    ref: refSchema,
    answered: z.literal('run'),
    action: z.literal('answer'),
    item: attentionQueueItemVariants.ask,
    runId: z.string(),
    continuation: answerContinuationSchema,
  }),
]);
export type AnswerAttentionItemResult = z.infer<typeof answerAttentionItemResultSchema>;

function answerRequest(input: AnswerAttentionItemInput): AttentionAnswerRequest {
  const text = input.text === undefined ? {} : { text: input.text };
  return input.recommended === true
    ? { recommended: true, ...text }
    : { choose: input.choose ?? [], ...text };
}

const ANSWER_REFUSALS = [
  'unknown_ref',
  'item_closed',
  'item_moved',
  'takes_no_answer',
  'not_permitted',
  'run_deleted',
  'claim_held',
  'already_answered',
  'answer_invalid',
] as const;

async function answerOutcome(
  deps: AnswerDeps,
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
          continuation: await answerContinuation(deps, result.item.run.id, result.continues),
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
    case 'claim_held':
      return claimHeld(ref, result.claim);
    case 'refused':
      return refuse({
        code: 'already_answered',
        message: `Item '${ref}' was already answered differently; that answer stands.`,
      });
  }
}

/** Answer the item a ref names, pinned to the pause the ref was handed out at. */
const attentionAnswer = operationOver<AnswerDeps>()(operatorDeclarations.attentionAnswer, {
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
      // Covers RecommendationRefusedError and an option the wait does not declare.
      if (error instanceof AttentionAnswerInvalidError)
        return refuse({ code: 'answer_invalid', message: error.message });
      throw error;
    }
  },
});

export const withdrawAttentionItemInputSchema = z.strictObject({
  ref: refSchema.describe(
    "The ask's ref, or wait: followed by a completed run's id, for that run's open waits"
  ),
});

/** A withdrawal's result: `unchanged` when it was already withdrawn. */
export const withdrawAttentionItemResultSchema = z.object({
  ...closeFields,
  action: z.literal('withdraw'),
  /** The ask, or the run's waits, as they were read. */
  item: attentionQueueItemSchema,
});

/** Withdraw an ask, or the open waits a completed run left: they close unanswered. */
const attentionWithdraw = operation(operatorDeclarations.attentionWithdraw, {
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
      'claim_held',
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
      case 'claim_held':
        return claimHeld(ref, result.claim);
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
    set: attentionLabelsSchema
      .optional()
      .describe('The labels to set, each replacing any value its key had'),
    unset: z.array(attentionLabelKeySchema).optional().describe('The label keys to remove'),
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
  ask: "is an ask a completed run left; only a paused run's attention wait carries labels.",
} as const;

/** Set and remove labels on the attention wait a ref names. */
const attentionLabel = operation(operatorDeclarations.attentionLabel, {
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

/**
 * Why the feed did not read: a cursor this install did not sign (another install's, an
 * altered one, or text that is not a cursor), or a project spec that names no one project.
 */
export const attentionFeedRefusals = refusalSet({
  name: 'AttentionFeedRefusal',
  schema: z.discriminatedUnion('code', [
    z.object({ code: z.literal('cursor_invalid'), message: z.string() }),
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    inputInvalidRefusalSchema,
  ]),
  kinds: {
    cursor_invalid: 'invalid',
    ...projectTargetRefusalKinds,
    input_invalid: 'invalid',
  },
  described: {
    invalid: 'The cursor is not one this install signed, or the request does not fit',
    unknown: 'No project matches the spec',
  },
});

/**
 * The longest a feed waits. A server's Bun `idleTimeout` (255 s, `server/src/index.ts`) closes
 * a request that sends nothing for longer, so a wait stays under it.
 */
const FEED_MAX_WAIT_SECONDS = 240;

/**
 * The feed's input. Its scope is `project`, or the whole install; `all` says the install
 * outright, so a host that defaults a missing `project`, as the CLI does from its working
 * directory, can tell "none given" from "the install".
 */
export const attentionFeedInputSchema = z
  .strictObject({
    after: z
      .string()
      .min(1)
      .optional()
      .describe(
        'The cursor the last batch returned: the batch waits for what changed since it. Without it, the batch is the current set, at once'
      ),
    timeout: z
      .number()
      .int()
      .min(0)
      .max(FEED_MAX_WAIT_SECONDS)
      .optional()
      .describe(
        `With after: how many seconds to wait for a change, at most ${FEED_MAX_WAIT_SECONDS} (the default)`
      ),
    project: z
      .string()
      .min(1)
      .optional()
      .describe('One project, by id, name or key; without it, the whole install'),
    all: z.literal(true).optional().describe('The whole install'),
    label: attentionLabelsSchema.optional().describe('Exact label matches; every one must hold'),
  })
  .refine(input => !(input.project !== undefined && input.all === true), {
    message: 'Use project or all, not both',
  });

/**
 * A feed's batch. `changed`: `items` are the items new or changed since the cursor (every
 * item without one), `open` every ref still open, so a ref of the cursor missing from it
 * closed, and `degraded` the rows that did not read, which are never reported closed.
 * `timeout`: nothing changed before the wait ended. Either way `cursor` is the next one.
 */
export const attentionFeedResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('changed'),
    cursor: z.string(),
    items: z.array(attentionQueueItemSchema),
    open: z.array(refSchema),
    degraded: z.array(attentionDegradedSchema).optional(),
  }),
  z.object({ outcome: z.literal('timeout'), cursor: z.string() }),
]);

/** Wait until the attention items in a scope differ from a cursor, then return what changed. */
const attentionFeed = operationOver<{
  queue: AttentionQueueSource;
  runTargets: Pick<RunTargetDeps['runTargets'], 'codebases'>;
}>()(operatorDeclarations.attentionFeed, {
  input: attentionFeedInputSchema,
  result: attentionFeedResultSchema,
  refusals: {
    set: attentionFeedRefusals,
    codes: ['cursor_invalid', 'unknown_project', 'project_ambiguous'],
  },
  run: async (deps, { after, timeout = FEED_MAX_WAIT_SECONDS, project, label = {} }) => {
    let scope: AttentionQueueScope = { kind: 'all' };
    if (project !== undefined) {
      const resolved = await resolveTargetProject(deps.runTargets.codebases, project);
      if (!resolved.ok) return resolved;
      scope = { kind: 'project', project: resolved.project };
    }
    const key = feedCursorKey();
    const cursor = after === undefined ? undefined : decodeFeedCursor(after, key);
    if (after !== undefined && cursor === undefined)
      return attentionFeedRefusals.refuse({
        code: 'cursor_invalid',
        message:
          'The cursor is not one this install handed out. Start again without after to get the current set and a new cursor.',
      });
    const waited = await waitForAttentionChange(
      () => readAttentionList(deps.queue, { scope, labels: label, order: { by: 'age' } }),
      cursor,
      {
        deadlineAt: Date.now() + (cursor === undefined ? 0 : timeout * 1000),
        wake:
          deps.queue.store.subscribeAttention === undefined
            ? { everyMs: DEFAULT_ATTENTION_POLL_INTERVAL_MS }
            : { signal: deps.queue.store.subscribeAttention },
      }
    );
    const next = encodeFeedCursor(waited.batch.next, key);
    if (waited.kind === 'timeout')
      return { ok: true, result: { outcome: 'timeout' as const, cursor: next } };
    const { list, batch } = waited;
    return {
      ok: true,
      result: {
        outcome: 'changed' as const,
        cursor: next,
        items: batch.changed,
        open: batch.open,
        ...(list.degraded.length === 0 ? {} : { degraded: list.degraded }),
      },
    };
  },
});

/** The attention operations; each is an entry on the operator table. */
export const attentionOperationEntries = {
  attentionGet,
  attentionAnswer,
  attentionWithdraw,
  attentionLabel,
  attentionFeed,
} as const;

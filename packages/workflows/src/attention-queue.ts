/**
 * The attention queue: everything that needs someone, as a typed item an answerer outside
 * Archon can list, filter, count and read without parsing prose (#4039).
 *
 * `listAttentionQueue` is the one reader. A paused or stalled run is not stored as an item:
 * it is derived into one each time the list is read (`toAttentionQueueItems`), so the run
 * keeps owning its pause or stall. An item may also have no run; `AttentionQueueSource.itemsWithoutRun`
 * is where those come from. Labels are data. The queue filters them by exact match and
 * sorts them as plain strings, and nothing here depends on who is asking.
 */
import {
  isAttentionDegraded,
  splitAttentionRead,
  type AttentionRead,
} from './schemas/attention-degraded';
import { z } from 'zod';
import { artifactPointerSchema } from './schemas/artifact-pointer';
import { approvalDecisionConfigSchema } from './schemas/gate-node';
import {
  attentionFormSchema,
  attentionLabelsSchema,
  attentionOptionSchema,
  attentionRecommendationSchema,
} from './schemas/wait-node';
import {
  queuedRunAttention,
  runAttention,
  runAttentionUnreadableReasonSchema,
  toolCallAttentionSchema,
  workflowItemSchema,
  type QueuedRunAttention,
  type WorkflowItem,
  type WorkflowRun,
} from './schemas/workflow-run';
import { readRootRun } from './item-of-run';
import { workflowRunStatusSchema } from './schemas/run-status';
import {
  stoppedLimitSchema,
  stoppedRefusalSchema,
  triggerFileReportSchema,
} from './schemas/run-metadata';
import { bindingRefusalSchema, refusalCauseSchema } from './schemas/binding-refusal';
import { observeLostOwners, type LostOwner, type OwnerObserver } from './owner-observation';
import {
  needsOwnProcess,
  resolveRunAttention,
  type RunAttentionReadStore,
} from './run-attention-resolution';
import { givenUpAttention } from './given-up-attention';
import { projectRefForRun, projectRefSchema, type ProjectRef } from './project-ref';
import type { IWorkflowStore } from './store';
import type { PreparingStart } from './resource-start-store';
import type { AttentionScope } from './attention-scope';
import { isItemWithoutRunRef } from './attention-item-refs';
import { limitFailureProvider } from './node-record-reader';
import {
  heldRun,
  runIdOfRef,
  runItemRef,
  toAttentionQueueItems,
  type AttentionQueueItemSources,
} from './run-queue-items';

/** Where a fan-out child sits in its parent: the parent run, the fan-out node, the item index. */
export const fanOutPositionSchema = z.object({
  parentRunId: z.string(),
  nodeId: z.string(),
  index: z.number().int().nonnegative(),
});
export type FanOutPosition = z.infer<typeof fanOutPositionSchema>;

/** Pointers to the context an answerer may read. Paths only, never their content. */
export const attentionQueueContextSchema = z.object({
  artifactsDir: z.string().nullable(),
  transcript: z.string().nullable(),
  workingPath: z.string().nullable(),
  branch: z.string().nullable(),
});

/** The run that holds an item: what it is part of and where its context is. */
const heldRunFields = {
  id: z.string(),
  workflow: z.string(),
  /** The run's direct parent run, for every child run; null for a top-level run. */
  parentRunId: z.string().nullable(),
  /** Set when the run is a `fan_out:` child; null for every other run. */
  fanOut: fanOutPositionSchema.nullable(),
  context: attentionQueueContextSchema,
};
/** A run paused at a node for an answer; `occurrence` names this pause of it. */
const answerableRunSchema = z.object({
  ...heldRunFields,
  node: z.string(),
  occurrence: z.string(),
});

const itemBase = {
  /** The item's identity, handed out with it and taken back to read or answer it; opaque. */
  ref: z.string().min(1),
  /** Null only when the item's run has no trusted storage root, so there is no key to give. */
  project: projectRefSchema.nullable(),
  /** The item (`workflow run --item`) the work belongs to, when it belongs to one. */
  item: workflowItemSchema.optional(),
  /**
   * The item has priority (`schemas/item-priority.ts`): its queued starts go ahead of ordinary
   * ones. False when the work belongs to no item.
   */
  priority: z.boolean(),
  /** 1, plus one for every label write since the item opened. */
  revision: z.number().int().positive(),
  labels: attentionLabelsSchema,
  /** When the item opened: the pause, or the raised stall; null when it records no time (gates). */
  pausedAt: z.string().datetime().nullable(),
};

/** Why a run failed: its error or null; `outcomeUnknown` names nodes whose outcome is uncertain. */
const failedRunSchema = z.object({
  error: z.string().nullable(),
  outcomeUnknown: z.array(z.string()).optional(),
});
/** The project's checkout a start on the item runs from (`--cwd`), or null with no project. */
const startCheckoutSchema = z.string().nullable();

/**
 * One queue item. `kind` says what it asks: `attention` is a question, answered with
 * `answer`; `awaiting_response` is a gate, answered with one of its `decisions`; both by
 * their ref, as `pauseAnswerChoices` spells it;
 * `usage_limit` is a run waiting for a provider usage limit, or a rate limit that outlasted
 * its retries, that tries again by itself at `resetAt` (the provider's reported reset, or a
 * computed backoff for a rate limit) and needs no answer; `stalled`, which takes no answer,
 * is one provider stream of a running run whose open tool calls or background work made no
 * progress past the configured threshold: the work goes on, and nothing ends it by itself,
 * so someone ends the turn, stops the named call, or keeps waiting; `unreadable` is a paused run
 * nothing can describe, which someone has to look at and resume or abandon; `owner_lost`
 * is a run, a sub-run included, that needs a process to move and whose owner this process
 * can prove gone, on any item or none: a running run or a paused parent its finished sub-runs
 * released (`resume` or `abandon` moves it), a pending sub-run (`abandon` moves it), or a
 * pending admitted start no process runs (`start`, which `archon trigger execute` or
 * `abandon` moves). A parent paused on an unfinished sub-run is not listed for it: the sub-run is. It still holds whatever it held, its
 * item and its resource slot among them, and the engine never ends it by itself;
 * `overdue_wait` is an item whose waits a completed run left (`returns.waits`) are still
 * open past their deadline, which the awaited event, another run of the waiting workflow
 * on the item, or a withdrawal closes; `stopped`, which takes no answer, is an item whose newest
 * step (not an `observes: true` run) failed after launch, or completed starting no step, asking
 * nothing and ending nothing, until a newer step, its end or its merge; or a failed run whose
 * outcome is unknown, until it is resumed or abandoned;
 * `run_failed`, which takes no answer, is a failed top-level run no stop shows: one that
 * observes its item (`observes: true`), until a later run of its workflow on the item, its
 * resume or abandon, or the item's end or merge; one that failed at launch on an item, whatever
 * its role or the item's state, until a later run of its workflow on the item, its resume or
 * abandon; or one on no item, until a later top-level run of its workflow on no item in the
 * same project, its resume or abandon;
 * `refused_start` is a refused start that no step on its item has answered since;
 * `preparation_lost` is a binding start whose preparer this process can prove gone, which
 * `archon trigger recover-preparation` returns to pending; `usage_limited_start` is a queued
 * start a provider's usage limit (`resetAt`, the paused run `heldBy`) holds, which the first
 * drain after the reset decides again and which takes no answer; `no_waker` is the install's due
 * continuations while no waker can pass (`noWakerItems`), which takes no answer;
 * `unread_trigger_files` is the install's trigger files with `on` that do not read
 * (`unreadTriggerFilesItems`), each refusing only the starts it would make, which takes no
 * answer and closes once each file is fixed or removed.
 *
 * `run` is the run that holds the item. A gate, a usage-limit wait, a stall and an
 * unreadable pause are always a run. A question may have none: then nothing is paused on
 * it, and its `ref` is all that names it.
 */
export const attentionQueueItemSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('attention'),
    ...itemBase,
    run: answerableRunSchema.optional(),
    message: z.string(),
    form: attentionFormSchema,
    /** An ask's options also say what each one costs. */
    options: z.array(attentionOptionSchema.extend({ cost: z.string().min(1).optional() })),
    /** The option with id `other` is the reserved one: an answer choosing it needs text. */
    other: z.literal(true).optional(),
    recommendation: attentionRecommendationSchema.optional(),
    /** Why an ask has no recommendation, in its stage's words, when the stage gave a reason. */
    noRecommendation: z.string().min(1).optional(),
    /** An ask's context: what is at stake and why it came up. */
    context: z.string().optional(),
    /** Artifacts an ask points its answerer to. */
    artifacts: z.array(artifactPointerSchema).optional(),
    /** Set on an ask a completed run left: the run, which no longer holds anything. */
    askedIn: z.object({ runId: z.string(), workflow: z.string() }).optional(),
  }),
  z.object({
    kind: z.literal('awaiting_response'),
    ...itemBase,
    run: answerableRunSchema,
    message: z.string(),
    /** The decisions the gate accepts. */
    decisions: z.array(approvalDecisionConfigSchema),
  }),
  z.object({
    kind: z.literal('usage_limit'),
    ...itemBase,
    run: z.object({ ...heldRunFields, node: z.string() }),
    resetAt: z.string().datetime(),
    provider: z.string().optional(),
  }),
  z.object({
    kind: z.literal('stalled'),
    ...itemBase,
    run: z.object({ ...heldRunFields, node: z.string() }),
    provider: z.string().optional(),
    /** The last progress the engine saw on the stalled work: the latest of `calls`. */
    quietSince: z.string().datetime(),
    /** The open calls that stalled, a background task among them. */
    calls: z.array(
      toolCallAttentionSchema.pick({
        toolCallId: true,
        name: true,
        title: true,
        startedAt: true,
        lastProgressAt: true,
      })
    ),
  }),
  z.object({
    kind: z.literal('unreadable'),
    ...itemBase,
    run: z.object(heldRunFields),
    reason: runAttentionUnreadableReasonSchema,
    detail: z.string(),
  }),
  z.object({
    kind: z.literal('owner_lost'),
    ...itemBase,
    run: z.object(heldRunFields),
    /** The run's stored status, unchanged: the engine never ends it by itself. */
    observedStatus: workflowRunStatusSchema,
    /**
     * Set when the run is a pending admitted start that no process runs: the request and
     * host `archon trigger execute <requestId> --host <hostId>` runs it once with.
     */
    start: z.object({ requestId: z.string(), hostId: z.string() }).optional(),
  }),
  z.object({
    kind: z.literal('overdue_wait'),
    ...itemBase,
    /** The completed run that left the waits, which holds nothing while the item waits. */
    waitingIn: z.object({ runId: z.string(), workflow: z.string() }),
    /** What the item waits for: any one of them meets the set. */
    waits: z.array(z.object({ event: z.string(), about: z.string() })).min(1),
    /** The earliest deadline of the set, which has passed. `pausedAt` is when it opened. */
    deadline: z.string().datetime(),
  }),
  z.object({
    kind: z.literal('stopped'),
    ...itemBase,
    /** The run that stopped the item and its outcome; `pausedAt` is when it ended. */
    stoppedIn: z.object({
      runId: z.string(),
      workflow: z.string(),
      outcome: z.string().nullable(),
    }),
    /** The run's declared `returns.summary`, or null when it declares or gave none. */
    summary: z.string().nullable(),
    /** Set when the start the run caused was refused: at its limit, or before launch. */
    limit: stoppedLimitSchema.optional(),
    refused: z.array(stoppedRefusalSchema).optional(),
    /**
     * Set when trigger files that may bind the run's end did not read when it completed, so a
     * start it should have caused may be missing: each file, why, and the command that fixes it.
     */
    handOffIncomplete: z.array(triggerFileReportSchema).optional(),
    /** Set when the run failed. */
    failed: failedRunSchema.optional(),
    /** Set when the run was cancelled or abandoned, which decides nothing about the item. */
    cancelled: z.literal(true).optional(),
    checkout: startCheckoutSchema,
  }),
  z.object({
    kind: z.literal('run_failed'),
    ...itemBase,
    /** The failed run; `pausedAt` is when it ended. */
    failedIn: z.object({ runId: z.string(), workflow: z.string() }),
    failed: failedRunSchema,
    checkout: startCheckoutSchema,
    /**
     * Where the run is started again (`restartFrom`): from its record with
     * `workflow run --supersedes`, or, for a run on a pull request's head, from its binding.
     */
    restart: z.enum(['record', 'binding']),
    /**
     * Whether the run's record lets `workflow resume` accept it (`recordedResumeRefusal`):
     * not one whose files retention retired, or one that failed before its checkout was
     * prepared, as a launch failure can.
     */
    resumable: z.boolean(),
  }),
  z.object({
    kind: z.literal('refused_start'),
    ...itemBase,
    /**
     * A binding start refused as its binding row records it (`bindingRefusalSchema`) that no
     * run caused (a fire, a schedule, a webhook or a label), or that a run caused (`causedBy`;
     * that run's stop shows it too): one on another item, or one on this item once a later
     * step moved it on, or always when the binding itself cannot start, when `binding` names
     * the file, why and the fix. `pausedAt` is when it was refused. It takes no answer; a run
     * on the item other than a sibling start of the same end, or a later start of the same
     * binding on it, closes it.
     */
    start: z.object({
      receiptId: z.string(),
      bindingId: z.string(),
      hostId: z.string().nullable(),
      workflow: z.string().nullable(),
      itemKey: z.string(),
      ...bindingRefusalSchema.shape,
      /**
       * `reason` in words (`refusalText`), so a reader need not know the codes; the code
       * itself for one this binary does not know. Match on `reason`, never on this text.
       */
      reasonText: z.string(),
      causedBy: refusalCauseSchema.optional(),
      /**
       * `archon trigger retry <receiptId>` accepts it: its receipt names a run's end, failure
       * or settled asks as its cause, which the retry rebuilds it from.
       */
      retryable: z.boolean(),
    }),
  }),
  z.object({
    kind: z.literal('preparation_lost'),
    ...itemBase,
    /**
     * The binding start whose preparer is provably gone: it stays `preparing`, owned by
     * `ownerId`, and nothing prepares it again until `archon trigger recover-preparation`
     * returns it to pending. `pausedAt` is when the preparation was claimed.
     */
    start: z.object({
      receiptId: z.string(),
      bindingId: z.string(),
      hostId: z.string().nullable(),
      workflow: z.string().nullable(),
      /** The item key the start names, also before a start has made the item. */
      itemKey: z.string().nullable(),
      ownerId: z.string(),
    }),
  }),
  z.object({
    kind: z.literal('unreadable_start'),
    ...itemBase,
    /**
     * A queued request whose stored launch does not read. Admission keeps queue order, so
     * the `behind` requests queued after it on its resource and host wait until it is
     * withdrawn (`archon trigger withdraw <requestId>`). `pausedAt` is when it was queued.
     */
    start: z.object({
      requestId: z.string(),
      resource: z.string(),
      hostId: z.string(),
      behind: z.number().int().nonnegative(),
    }),
  }),
  z.object({
    kind: z.literal('usage_limited_start'),
    ...itemBase,
    /** A queued start with no run yet; `pausedAt` is when it queued, null if not recorded. */
    start: z.object({
      requestId: z.string(),
      resource: z.string(),
      hostId: z.string(),
      workflow: z.string(),
    }),
    provider: z.string(),
    resetAt: z.string().datetime(),
    heldBy: z.string(),
  }),
  z.object({
    kind: z.literal('no_waker'),
    ...itemBase,
    /** Every due continuation a wake pass would take, in the order it takes them. */
    continuations: z
      .array(
        z.object({ runId: z.string(), workflow: z.string(), project: projectRefSchema.nullable() })
      )
      .min(1),
    /** When the gone watch or server last recorded a pass; null when none is recorded. */
    lastPass: z.string().nullable(),
    /** The commands that start a waker on this install's store. */
    wakeWith: z.array(z.string()).min(1),
  }),
  z.object({
    kind: z.literal('unread_trigger_files'),
    ...itemBase,
    /**
     * Every trigger file with `on` in `ARCHON_HOME/triggers` that does not read, or the
     * directory itself when it cannot be listed: the file, why, and the command that fixes
     * it. Each refuses only the starts it would make; a run whose end it may bind records it
     * on its stop (`handOffIncomplete`).
     */
    files: z.array(triggerFileReportSchema).min(1),
  }),
]);
export type AttentionQueueItem = z.infer<typeof attentionQueueItemSchema>;
/** An item a run holds. */
export type RunAttentionQueueItem = Exclude<
  AttentionQueueItem,
  { kind: Exclude<AttentionQueueItemWithoutRun['kind'], 'attention'> }
> & {
  run: object;
};
/** True when a run holds `item`; narrows to its `run`. */
export function isHeldByRun(item: AttentionQueueItem): item is RunAttentionQueueItem {
  return 'run' in item && item.run !== undefined;
}
/** The run that holds `item`, or undefined when no run holds it. */
export function heldRunOf(item: AttentionQueueItem): RunAttentionQueueItem['run'] | undefined {
  return isHeldByRun(item) ? item.run : undefined;
}
/** The occurrence an answer to `item` resolves; null for an item nobody answers. */
export function itemOccurrence(item: AttentionQueueItem): string | null {
  const run = heldRunOf(item);
  return run !== undefined && 'occurrence' in run ? run.occurrence : null;
}
/** The ended run that left an item no run holds (an ask, overdue waits, a stop, its failure), else undefined. */
export function leftByRun(
  item: AttentionQueueItem
): { runId: string; workflow: string } | undefined {
  if (item.kind === 'attention') return item.askedIn;
  if (item.kind === 'stopped')
    return { runId: item.stoppedIn.runId, workflow: item.stoppedIn.workflow };
  if (item.kind === 'run_failed') return item.failedIn;
  return item.kind === 'overdue_wait' ? item.waitingIn : undefined;
}
/** An ask a completed run left: a question no run holds. */
export type AskQueueItem = Extract<AttentionQueueItem, { kind: 'attention' }> & {
  run?: undefined;
};
/** An item no run holds. */
export type AttentionQueueItemWithoutRun =
  | AskQueueItem
  | Extract<
      AttentionQueueItem,
      {
        kind:
          | 'overdue_wait'
          | 'stopped'
          | 'run_failed'
          | 'refused_start'
          | 'preparation_lost'
          | 'unreadable_start'
          | 'usage_limited_start'
          | 'no_waker'
          | 'unread_trigger_files';
      }
    >;
/** An overdue wait's queue item. */
export type OverdueWaitQueueItem = Extract<AttentionQueueItem, { kind: 'overdue_wait' }>;
/** A stopped item's queue item. */
export type StoppedQueueItem = Extract<AttentionQueueItem, { kind: 'stopped' }>;
/** The queue item of a failed run that observes its item. */
export type RunFailedQueueItem = Extract<AttentionQueueItem, { kind: 'run_failed' }>;
/** A refused start's queue item. */
export type RefusedStartQueueItem = Extract<AttentionQueueItem, { kind: 'refused_start' }>;
/** A lost binding preparation's queue item. */
export type PreparationLostQueueItem = Extract<AttentionQueueItem, { kind: 'preparation_lost' }>;
/** An unreadable queued request's queue item. */
export type UnreadableStartQueueItem = Extract<AttentionQueueItem, { kind: 'unreadable_start' }>;

/** What the queue reads: the store, and the host's record of each checkout's branch. */
export interface AttentionQueueSource {
  store: Pick<
    IWorkflowStore,
    | 'listAttentionQueueRows'
    | 'getWorkflowRun'
    | 'getWorkflowRunForAttention'
    | 'getCodebase'
    | 'getItem'
    | 'getItemPriority'
    | 'listEventsForRuns'
  >;
  /** The branch of a run's checkout; null when the host has no record of one. */
  branchOf(run: WorkflowRun): Promise<string | null>;
  /**
   * The open items no run holds, such as the asks completed runs left, their overdue waits and
   * the items they stopped (the readers in `queue-items-without-run.ts`), which a host sets here. It is where a source of such items joins the one reader. An entry
   * that does not read is reported in its place. With `scope`, stopped items and failed runs
   * that stopped no item only where it covers them (`AttentionScope`); one outside it is absent, open
   * or not.
   * With `reads`, the host uses the reads a caller already made instead of reading again, so
   * an item read and its questions see one snapshot (`readInstallFacts`).
   */
  itemsWithoutRun?(
    scope?: AttentionScope,
    reads?: { preparing: readonly PreparingStart[] }
  ): Promise<readonly AttentionRead<AttentionQueueItemWithoutRun>[]>;
  /** Without it the queue lists no `owner_lost` items and an item read observes no owners. */
  ownerLost?: OwnerObserver;
}

/** The item `itemId` names and whether it has priority, as a queue item carries them. */
export async function queueItemOf(
  store: Pick<IWorkflowStore, 'getItem' | 'getItemPriority'>,
  itemId: string | null
): Promise<Pick<AttentionQueueItemSources, 'item' | 'priority'>> {
  const item = itemId === null ? null : await store.getItem(itemId);
  return withPriority(store, item);
}

/** `item` and whether it has priority; false without an item. */
export async function withPriority(
  store: Pick<IWorkflowStore, 'getItemPriority'>,
  item: WorkflowItem | null
): Promise<Pick<AttentionQueueItemSources, 'item' | 'priority'>> {
  return { item, priority: item !== null && (await store.getItemPriority(item.id)) !== null };
}

export type CodebaseCache = Map<string, Promise<AttentionQueueItemSources['codebase']>>;

function codebaseFor(
  source: { store: Pick<IWorkflowStore, 'getCodebase'> },
  run: WorkflowRun,
  codebases: CodebaseCache
): Promise<AttentionQueueItemSources['codebase']> {
  if (run.codebase_id === null) return Promise.resolve(null);
  const cached = codebases.get(run.codebase_id) ?? source.store.getCodebase(run.codebase_id);
  codebases.set(run.codebase_id, cached);
  return cached;
}

/** The project `run` belongs to, by the rule its queue item reports. */
export async function runProject(
  source: { store: Pick<IWorkflowStore, 'getCodebase'> },
  run: WorkflowRun,
  codebases: CodebaseCache = new Map()
): Promise<ProjectRef | null> {
  return projectRefForRun(run, await codebaseFor(source, run, codebases));
}

/** `store` with a row that does not read as missing: that row's own queue entry reports it. */
function readableRuns(
  store: Pick<IWorkflowStore, 'getWorkflowRunForAttention'>
): RunAttentionReadStore {
  return {
    getWorkflowRun: async id => {
      const run = await store.getWorkflowRunForAttention(id);
      return run === null || isAttentionDegraded(run) ? null : run;
    },
  };
}

/** Whether `run`'s own owner is proven gone; an owner nobody could observe is not. */
type OwnerLostCheck = (run: WorkflowRun) => boolean | Promise<boolean>;

/**
 * The items `run` holds for `attention`. This is where a lost owner ends a stall: a process
 * that died mid-call leaves it on the row, and nothing is left to end the turn. Only the
 * stalled run's own owner counts, because sub-runs can run in processes of their own: a lost
 * parent or sibling says nothing about a live one. The list and the stream pass the
 * owners they observed; the single read has already answered `owner_lost` for such a run.
 */
async function itemsFor(
  source: AttentionQueueSource,
  run: WorkflowRun,
  attention: QueuedRunAttention,
  codebases: CodebaseCache,
  isOwnerLost: OwnerLostCheck
): Promise<RunAttentionQueueItem[]> {
  if (attention.kind === 'stalled_tool_calls' && (await isOwnerLost(run))) return [];
  return toAttentionQueueItems(run, attention, {
    codebase: await codebaseFor(source, run, codebases),
    branch: await source.branchOf(run),
    // Only a run started for an item has one, so most reads skip the store.
    ...(await queueItemOf(
      source.store,
      (await readRootRun(readableRuns(source.store), run))?.item_id ?? null
    )),
    // The wait stores no provider, so a binary that reads it strictly still reads it.
    ...(attention.kind === 'usage_limit'
      ? {
          limitProvider: limitFailureProvider(
            await source.store.listEventsForRuns([run.id], ['node_failed']),
            run.id,
            attention.nodeId
          ),
        }
      : {}),
  });
}

/**
 * The attention that makes `run` an item of its own. A parent blocked on sub-runs is one
 * only when the walk the single read uses stops at the parent, because its sub-run tree
 * cannot be read; otherwise the walk reaches a child, which is listed by its own row.
 */
async function ownQueuedAttention(
  source: AttentionQueueSource,
  run: WorkflowRun
): Promise<QueuedRunAttention | undefined> {
  const givenUp = givenUpAttention(run);
  if (givenUp !== undefined) return givenUp;
  const own = queuedRunAttention(run);
  if (own !== undefined || run.status !== 'paused') return own;
  const resolution = await resolveRunAttention(source.store, run);
  return resolution.kind === 'attention' && resolution.attention.runId === run.id
    ? queuedRunAttention(run, resolution.attention)
    : undefined;
}

/**
 * The items `run` holds on its own: one for a paused run, one per stalled stream of a
 * running run, and none for any other run or for a parent whose walk reaches a child,
 * which is an item by its own row. The list and the stream use this one rule, and
 * each passes the owners it observed as `isOwnerLost`.
 */
export async function attentionQueueItemsForRun(
  source: AttentionQueueSource,
  run: WorkflowRun,
  codebases: CodebaseCache = new Map(),
  isOwnerLost: OwnerLostCheck = () => false
): Promise<RunAttentionQueueItem[]> {
  const attention = await ownQueuedAttention(source, run);
  return attention === undefined ? [] : itemsFor(source, run, attention, codebases, isOwnerLost);
}

/** The `owner_lost` item of `run`, whose owner `lost` proves gone. */
async function ownerLostItem(
  source: AttentionQueueSource,
  run: WorkflowRun,
  lost: LostOwner,
  codebases: CodebaseCache
): Promise<RunAttentionQueueItem> {
  const sources: AttentionQueueItemSources = {
    codebase: await codebaseFor(source, run, codebases),
    branch: await source.branchOf(run),
    ...(await queueItemOf(
      source.store,
      (await readRootRun(readableRuns(source.store), run))?.item_id ?? null
    )),
  };
  return {
    kind: 'owner_lost',
    ref: runItemRef(run.id),
    project: projectRefForRun(run, sources.codebase),
    ...(sources.item === null ? {} : { item: sources.item }),
    priority: sources.priority,
    revision: 1,
    labels: {},
    pausedAt: null,
    run: heldRun(run, sources),
    observedStatus: run.status,
    ...lost,
  };
}

/**
 * The runs of `runs` that wait on a process themselves (`needsOwnProcess`) and whose owner is
 * proven gone, each with what proves it.
 */
async function lostOwnersOf(
  source: AttentionQueueSource,
  runs: readonly WorkflowRun[]
): Promise<ReadonlyMap<string, LostOwner>> {
  if (source.ownerLost === undefined) return new Map();
  const reader = readableRuns(source.store);
  const waiting: WorkflowRun[] = [];
  for (const run of runs) if (await needsOwnProcess(reader, run)) waiting.push(run);
  const observed = await observeLostOwners(source.ownerLost, waiting);
  return new Map(
    waiting.flatMap((run, index) => {
      const lost = observed[index];
      return lost == null ? [] : [[run.id, lost] as const];
    })
  );
}

/** The items the store's queue rows hold, in the rows' order. */
async function runAttentionQueueItems(
  source: AttentionQueueSource,
  runs: readonly AttentionRead<WorkflowRun>[],
  isOwnerLost: OwnerLostCheck
): Promise<AttentionRead<RunAttentionQueueItem>[]> {
  const unreadableIds = new Set(splitAttentionRead(runs).degraded.map(report => report.runId));
  const reportedUnreadableRun = new Error('Run already reported unreadable by attention batch');
  const unreadableDescendant = new Error('Unreadable attention descendant');
  const batchSource: AttentionQueueSource = {
    ...source,
    store: {
      listAttentionQueueRows: () => source.store.listAttentionQueueRows(),
      getWorkflowRunForAttention: id => source.store.getWorkflowRunForAttention(id),
      getCodebase: id => source.store.getCodebase(id),
      getItem: id => source.store.getItem(id),
      getItemPriority: id => source.store.getItemPriority(id),
      listEventsForRuns: (...args) => source.store.listEventsForRuns(...args),
      getWorkflowRun: async id => {
        // The batch already reports this row. Rereading it could log stored parser text;
        // treating it as missing would instead invent a missing-child queue item.
        if (unreadableIds.has(id)) throw reportedUnreadableRun;
        const child = await source.store.getWorkflowRunForAttention(id);
        if (child !== null && isAttentionDegraded(child)) throw unreadableDescendant;
        return child;
      },
    },
  };
  const codebases: CodebaseCache = new Map();
  const items: AttentionRead<RunAttentionQueueItem>[] = [];
  for (const run of runs) {
    if (isAttentionDegraded(run)) {
      items.push(run);
      continue;
    }
    try {
      items.push(...(await attentionQueueItemsForRun(batchSource, run, codebases, isOwnerLost)));
    } catch (error) {
      if (error === reportedUnreadableRun) continue;
      if (error !== unreadableDescendant) throw error;
      items.push({ type: 'degraded', reason: 'run_unreadable', runId: run.id });
    }
  }
  return items;
}

/**
 * Every open item in the install: the one entry every surface lists through. The items
 * paused and stalled runs hold come first, in the store's order (most recently started run first),
 * then the runs whose owner is gone (`owner_lost`), oldest first, then the items no run
 * holds. A host that also needs the queue rows passes the ones it
 * read as `runs`, so both come from one read.
 */
export async function listAttentionQueue(
  source: AttentionQueueSource,
  runs?: readonly AttentionRead<WorkflowRun>[]
): Promise<AttentionRead<AttentionQueueItem>[]> {
  const rows = runs ?? (await source.store.listAttentionQueueRows());
  const unfinished = splitAttentionRead((await source.ownerLost?.runs()) ?? []);
  const lost = await lostOwnersOf(source, unfinished.values);
  const held = await runAttentionQueueItems(source, rows, run => lost.has(run.id));
  // A run both reads could not read is reported once.
  const reported = new Set(splitAttentionRead(held).degraded.map(report => report.runId));
  const codebases: CodebaseCache = new Map();
  const ownerLost: RunAttentionQueueItem[] = [];
  for (const run of unfinished.values) {
    const owner = lost.get(run.id);
    if (owner !== undefined) ownerLost.push(await ownerLostItem(source, run, owner, codebases));
  }
  return [
    ...held,
    ...unfinished.degraded.filter(report => !reported.has(report.runId)),
    ...ownerLost,
    ...((await source.itemsWithoutRun?.()) ?? []),
  ];
}

/** The sub-runs `run` is paused on; none for any other run. */
function blockingRunIds(run: WorkflowRun): readonly string[] {
  const attention = runAttention(run);
  if (attention?.kind === 'blocked_on_child') return [attention.childRunId];
  return attention?.kind === 'blocked_on_children' ? attention.childRunIds : [];
}

/**
 * The items a run stands for, none when it has no queue item. A parent blocked on sub-runs
 * stands for the first of them that is an item, by the walk `workflow wait` uses, or else for
 * the first whose owner is gone. Each run is judged as the list judges it.
 */
async function runQueueItems(
  source: AttentionQueueSource,
  run: WorkflowRun
): Promise<RunAttentionQueueItem[]> {
  const lost = (await lostOwnersOf(source, [run])).get(run.id);
  if (lost !== undefined) return [await ownerLostItem(source, run, lost, new Map())];
  const own = await ownQueuedAttention(source, run);
  if (own !== undefined) return itemsFor(source, run, own, new Map(), () => false);
  const resolution = await resolveRunAttention(source.store, run);
  if (resolution.kind === 'attention' && resolution.attention.runId === run.id) return [];
  const standIns =
    resolution.kind === 'attention' ? [resolution.attention.runId] : blockingRunIds(run);
  for (const id of standIns) {
    const child = await source.store.getWorkflowRun(id);
    const items = child === null ? [] : await runQueueItems(source, child);
    if (items.length > 0) return items;
  }
  return [];
}

/** The items of the run `runId` names (`runQueueItems`); undefined when there is no such run. */
async function readRunQueueItems(
  source: AttentionQueueSource,
  runId: string
): Promise<RunAttentionQueueItem[] | undefined> {
  const run = await source.store.getWorkflowRun(runId);
  return run === null ? undefined : runQueueItems(source, run);
}

/**
 * The item a run stands for (`readRunQueueItems`), null when it has none. Of a run with
 * several stalled streams, the one whose stall was raised first.
 */
export async function readAttentionQueueItem(
  source: AttentionQueueSource,
  runId: string
): Promise<RunAttentionQueueItem | null | undefined> {
  const items = await readRunQueueItems(source, runId);
  return items === undefined ? undefined : (items[0] ?? null);
}

/**
 * What an item ref names now: the item it was handed out with (`found`), a different
 * item where that one was (`moved`: the pause it named is over and its run holds another),
 * no open item (`none`), or nothing this install knows (`unknown`).
 */
export type AttentionItemRefRead =
  | { kind: 'found'; item: AttentionQueueItem }
  | { kind: 'moved'; item: AttentionQueueItem }
  | { kind: 'none' }
  | { kind: 'unknown' };

/** Read the item `ref` names: an item no run holds, or else the item of the run it names. */
export async function readAttentionQueueItemByRef(
  source: AttentionQueueSource,
  ref: string
): Promise<AttentionItemRefRead> {
  const withoutRun = (await source.itemsWithoutRun?.())?.find(
    (item): item is AttentionQueueItemWithoutRun => !isAttentionDegraded(item) && item.ref === ref
  );
  if (withoutRun !== undefined) return { kind: 'found', item: withoutRun };
  // An ask, a set of waits or a stop that closed is no longer an item: its ref names nothing open.
  if (isItemWithoutRunRef(ref)) return { kind: 'none' };
  const runId = runIdOfRef(ref);
  if (runId === '') return { kind: 'unknown' };
  const items = await readRunQueueItems(source, runId);
  if (items === undefined) return { kind: 'unknown' };
  const named = items.find(item => item.ref === ref);
  if (named !== undefined) return { kind: 'found', item: named };
  const [other] = items;
  return other === undefined ? { kind: 'none' } : { kind: 'moved', item: other };
}

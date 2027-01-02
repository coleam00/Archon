/**
 * The attention queue item's schema: one variant per kind, each named for the API, and the
 * union every reader and surface parses. `./attention-queue` derives items and re-exports it.
 */
import { unmetHoldSchema } from './schemas/hold';
import { runTimerSchema } from './schemas/item-role';
import { wayOutFields } from './schemas/run-move';
import { runStopRequestSchema } from './schemas/run-stop-request';
import { z } from 'zod';
import { restartFromSchema } from './schemas/restart-from';
import { startIdSchema } from './schemas/start-id';
import { questionArtifactSchema } from './schemas/artifact-pointer';
import { itemWaitAboutSchema } from './schemas/item-wait';
import {
  attentionFormSchema,
  attentionLabelsSchema,
  attentionOptionSchema,
  attentionRecommendationSchema,
} from './schemas/wait-node';
import {
  childLimitSchema,
  failedResumeRefusalSchema,
  runAttentionUnreadableReasonSchema,
  toolCallAttentionSchema,
  workflowItemSchema,
} from './schemas/workflow-run';
import { workflowRunStatusSchema } from './schemas/run-status';
import {
  stoppedLimitSchema,
  storedStoppedRefusalSchema,
  triggerFileReportSchema,
} from './schemas/run-metadata';
import {
  bindingRefusalSchema,
  refusalCauseSchema,
  refusedMessagesSchema,
} from './schemas/binding-refusal';
import { projectRefSchema } from './project-ref';
import { attentionClaimSchema } from './schemas/attention-claim';
import { overdueClockRuleSchema } from './schemas/clock-trigger';
import { nodeCredentialSchema, type NodeCredential } from './schemas/node-execution';
import { CREDENTIAL_SWITCH_OPERATION } from './credential-switch';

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
  /** When the item opened: the pause, or the raised stall; null when it records no time. */
  pausedAt: z.string().datetime().nullable(),
};

/**
 * Why a run failed: its error or null; `outcomeUnknown` names nodes whose outcome is uncertain,
 * and `resumeRefusal` says whether it can be resumed.
 */
const failedRunSchema = z.object({
  error: z.string().nullable(),
  outcomeUnknown: z.array(z.string()).optional(),
  /** Null when the run can be resumed (`runResume`); otherwise why not (`readFailedResume`). */
  resumeRefusal: failedResumeRefusalSchema.nullable(),
  /** With `other_home`, the host to resume it on, when the run records it. */
  resumeHost: z.string().optional(),
  /** The limits its `workflow:` children used up, to raise before a resume or a restart. */
  childLimits: z.array(childLimitSchema).optional(),
});

const askItemSchema = z
  .object({
    kind: z.literal('ask'),
    ...itemBase,
    run: answerableRunSchema.optional(),
    message: z.string(),
    /** The name its workflow gave an ask (`returns.names`), for code that acts on its answer. */
    name: z.string().optional(),
    form: attentionFormSchema,
    /** An ask's options also say what each one costs. */
    options: z.array(attentionOptionSchema.extend({ cost: z.string().min(1).optional() })),
    /** The option with id `other` is the reserved one: an answer choosing it needs text. */
    other: z.literal(true).optional(),
    recommendation: attentionRecommendationSchema.optional(),
    /** Why an ask has no recommendation, in its stage's words, when the stage gave a reason. */
    noRecommendation: z.string().min(1).optional(),
    /** When the engine answers the question `expired` and its run goes on, if nobody has. */
    deadline: z.string().datetime().optional(),
    /** An ask's context: what is at stake and why it came up. */
    context: z.string().optional(),
    /** The files the question names for its answerer to read. */
    artifacts: z.array(questionArtifactSchema).optional(),
    /** Set on an ask a completed run left: the run, which no longer holds anything. */
    askedIn: z.object({ runId: z.string(), workflow: z.string() }).optional(),
    /** Set while an operator holds the item; it lapses at `leaseEnds` with nothing acting. */
    claim: attentionClaimSchema.optional(),
  })
  .meta({
    id: 'AttentionQueueAskItem',
    description:
      'A question or approval a run holds, or an ask a completed run left, with its options and context. An answer closes it.',
  });

/**
 * Which credential ran out, by name and never by value, and the operation that switches its
 * vendor's default. Both are absent when the limit's failure recorded no credential. After a
 * switch, the paused run or held start goes again on the next wake pass or drain.
 */
const limitCredentialFields = {
  credential: nodeCredentialSchema.optional(),
  switchWith: z
    .object({ operation: z.literal(CREDENTIAL_SWITCH_OPERATION), vendor: z.string() })
    .optional(),
};

/**
 * What an item on a usage limit carries for it: the provider, and the credential that ran out
 * with the operation that switches its default when the limit recorded one.
 */
export function limitFields(limit: {
  provider: string;
  credential?: NodeCredential;
}): { provider: string } & z.infer<z.ZodObject<typeof limitCredentialFields>> {
  const { provider, credential } = limit;
  return credential === undefined
    ? { provider }
    : {
        provider,
        credential,
        switchWith: { operation: CREDENTIAL_SWITCH_OPERATION, vendor: credential.vendor },
      };
}

/** The credential a usage limit ran out on, as a line names it: by name, never by value. */
export function limitCredentialLabel(credential: NodeCredential): string {
  return credential.source === 'archon'
    ? `${credential.vendor} credential '${credential.name}'`
    : `the provider's own ${credential.vendor} login`;
}

/** A usage limit as a line names it: its provider, and the credential that ran out when recorded. */
export function usageLimitName(limit: { provider: string; credential?: NodeCredential }): string {
  const on = limit.credential === undefined ? '' : ` on ${limitCredentialLabel(limit.credential)}`;
  return `${limit.provider} usage or rate limit${on}`;
}

const usageLimitItemSchema = z
  .object({
    kind: z.literal('usage_limit'),
    ...itemBase,
    run: z.object({ ...heldRunFields, node: z.string() }),
    resetAt: z.string().datetime(),
    provider: z.string().optional(),
    ...limitCredentialFields,
  })
  .meta({
    id: 'AttentionQueueUsageLimitItem',
    description:
      "A run paused on a provider's usage limit, or on a rate limit that outlasted its retries. It tries again by itself at `resetAt`.",
  });

const stalledItemSchema = z
  .object({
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
  })
  .meta({
    id: 'AttentionQueueStalledItem',
    description:
      'A running run whose open tool calls or background work made no progress past the configured threshold. The work goes on and nothing ends it by itself: someone ends the turn (`runEndTurn`), stops the named call, or keeps waiting.',
  });

const unreadableItemSchema = z
  .object({
    kind: z.literal('unreadable'),
    ...itemBase,
    run: z.object(heldRunFields),
    reason: runAttentionUnreadableReasonSchema,
    detail: z.string(),
    ...wayOutFields,
  })
  .meta({
    id: 'AttentionQueueUnreadableItem',
    description:
      "A paused run nothing can describe or continue. `cause` says why, `moves` what can be done now (`runResume`, `runAbandon`). With reason `requirement_unmet` the user the run runs as has to connect an account, which `cause` names; a waker or a resume then continues it. With `checkout_unlinked` git does not link the run's worktree to the project's repository, and `cause` says how to repair that; then the same continues it. With `checkout_missing` the host that last tried to continue the run did not find its working directory; wake passes keep trying, and one continues it where the directory exists. With `ai_not_ready` the run's AI configuration or login cannot be used, and `cause` says why; a waker or a resume continues it once that is repaired. With `workflow_not_loadable` this version of Archon no longer loads the workflow the run started with, as after an upgrade that removed a form it uses; `cause` gives the load error, and the run can only be abandoned and its work started again. A run that was waiting on its child runs needs the resume.",
  });

const ownerLostItemSchema = z
  .object({
    kind: z.literal('owner_lost'),
    ...itemBase,
    run: z.object(heldRunFields),
    /** The run's stored status, unchanged: the engine never ends it by itself. */
    observedStatus: workflowRunStatusSchema,
    /**
     * Set when the run is a pending admitted start that no process runs: the start's id and
     * host `archon start execute <startId> --host <hostId>` runs it once with.
     */
    start: z.object({ requestId: z.string(), hostId: z.string() }).optional(),
    /** Set when the run, running or paused, was asked to stop. */
    stopRequested: runStopRequestSchema.optional(),
    ...wayOutFields,
  })
  .meta({
    id: 'AttentionQueueOwnerLostItem',
    description:
      'A run, a sub-run or an admitted start that needs a process to move it, and whose owner is provably gone. It still holds what it held, and the engine never ends it by itself: `cause` says why it is stuck, `moves` what can be done now (`runResume`, `runAbandon`, or running the start on its machine). A parent paused on an unfinished sub-run is not listed; the sub-run is. A sub-run whose process ran on another host is never listed here, because only that host can prove it gone: see `owner_elsewhere`.',
  });

const ownerElsewhereItemSchema = z
  .object({
    kind: z.literal('owner_elsewhere'),
    ...itemBase,
    /** The sub-run; `parentRunId` is the paused run that waits for it. */
    run: z.object({ ...heldRunFields, parentRunId: z.string() }),
    /** The process that executed the sub-run, on a host this one cannot check. */
    owner: z.object({ host: z.string(), pid: z.number().int().positive() }),
    /** When that process was last seen: its own record, or what stands in for it (`ownerElsewhere`). */
    lastSeenAt: z.string().datetime(),
    lastActivityAt: z.string().datetime().nullable(),
  })
  .meta({
    id: 'AttentionQueueOwnerElsewhereItem',
    description:
      'A sub-run still recorded as running that a paused parent waits for, whose process ran on another host and has not been seen for a while. This machine cannot check that process, so it may still run. On that host, resume the sub-run (`runResume`): it is refused there while the process lives. Only when that host is gone for good, abandon the sub-run (`runAbandon`) and then resume the parent. It closes by itself when the process is seen again or the sub-run ends.',
  });

const stoppingItemSchema = z
  .object({
    kind: z.literal('stopping'),
    ...itemBase,
    run: z.object(heldRunFields),
    /** The request; `pausedAt` is when it was made. */
    stopRequested: runStopRequestSchema,
  })
  .meta({
    id: 'AttentionQueueStoppingItem',
    description:
      'A run, running or paused, that was asked to stop (`runCancel`, or `runAbandon` of a run above it), until its executor has stopped it and records it cancelled. Any question it had is withdrawn. It asks nothing of anyone and closes by itself; when its executor is gone it is an `owner_lost` item instead.',
  });

const overdueWaitItemSchema = z
  .object({
    kind: z.literal('overdue_wait'),
    ...itemBase,
    /** The completed run that left the waits, which holds nothing while the item waits. */
    waitingIn: z.object({ runId: z.string(), workflow: z.string() }),
    /** What the item waits for: any one of them meets the set. */
    waits: z
      .array(
        z.object({
          event: z.string(),
          about: itemWaitAboutSchema,
          /** Why this wait cannot end at the moment; absent when no source reported a reason. */
          cannotEndReason: z.string().optional(),
        })
      )
      .min(1),
    /** The earliest deadline of the set, which has passed. `pausedAt` is when it opened. */
    deadline: z.string().datetime(),
  })
  .meta({
    id: 'AttentionQueueOverdueWaitItem',
    description:
      'An item whose waits a completed run left are still open past their deadline. The awaited event, another run of the waiting workflow on the item, or a withdrawal (`attentionWithdraw`) closes it.',
  });

/**
 * A binding start refused as its binding row records it (`bindingRefusalSchema`): what a
 * `refused_start` item lists, what a stop carries in `refusedStarts`, and what a drain reports
 * of each start it refused (`queuedStartRefusedSchema` in core).
 */
export const refusedStartSchema = z
  .object({
    startId: startIdSchema,
    receiptId: z.string(),
    bindingId: z.string(),
    hostId: z.string().nullable(),
    workflow: z.string().nullable(),
    itemKey: z.string().nullable(),
    ...bindingRefusalSchema.shape,
    /**
     * Why it was refused, in words (`refusalReasonText`): the binding's own reason, else the
     * file setting's, else `reason` in words, or the code itself for one this binary does
     * not know. Match on `reason`, never on this text.
     */
    reasonText: z.string(),
    causedBy: refusalCauseSchema.optional(),
    /**
     * The run this start restarts, when `archon workflow restart` recorded it (its start
     * cause is `restart`): it is started again by restarting that run, not by a trigger.
     */
    restartOf: z.string().optional(),
    /** A timer made this start, so its rule's next start replaces it; an event did, so nothing does. */
    timer: z.boolean().optional(),
    standsAlone: z.boolean().optional(),
    /** `startWithdraw` takes it: it is on no item, or its item went on or is done beside it. */
    withdrawable: z.boolean().optional(),
    /**
     * `archon start retry` can start it again: from the start it recorded, or from the kept
     * message its source refused (`refusalRetryable`). False for a start refused while its
     * inputs were mapped, and for a message Archon did not keep, whose `route` starts it.
     */
    retryable: z.boolean(),
  })
  .meta({ id: 'AttentionQueueRefusedStart' });

const stoppedItemSchema = z
  .object({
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
    /**
     * Set when the start the run caused was refused: at its limit, or before launch. `refused`
     * also holds a refused restart of the run (binding `restart`).
     */
    limit: stoppedLimitSchema.optional(),
    refused: z.array(storedStoppedRefusalSchema).optional(),
    /**
     * Set when trigger files that may bind the run's end did not read when it completed, so a
     * start it should have caused may be missing: each file, why, and the command that fixes it.
     * Every such stop is retryable by its `ref` (`archon trigger retry-hand-off --ref`), which hands the
     * run's end on to each file once it reads and takes it off this list.
     */
    handOffIncomplete: z.array(triggerFileReportSchema).optional(),
    /**
     * The refused starts on the item that this stop does not record (a fire, a schedule, a
     * webhook, a linked start, or one an earlier run caused), oldest first, each with its reason
     * and fix as a `refused_start` item carries it. Each is shown on this stop instead of as its
     * own `refused_start` item while the stop is listed, so the item is one decision
     * (`foldRefusedStartsOntoStops`). Assembled on each read; the run records none of it.
     */
    refusedStarts: z.array(refusedStartSchema).optional(),
    /**
     * Why the stop needs someone, in words and without its run (`stopCause`): set exactly when
     * `limit`, `refused`, `handOffIncomplete` or `refusedStarts` is. Match on those fields,
     * never on this text.
     */
    cause: z.string().optional(),
    /** Set when the run failed. */
    failed: failedRunSchema.optional(),
    /** Set when the run was cancelled before it ended, which decides nothing about the item. */
    cancelled: z.literal(true).optional(),
    /**
     * Set when restarting the run (`runRestart`) is an action this stop offers: it failed with a
     * known outcome or a restart of it was refused, and it starts from its record (`startAgainOf`).
     */
    restartable: z.literal(true).optional(),
    /** As on `run_failed`. Absent for a sub-run too, which is listed when its outcome is unknown. */
    restart: restartFromSchema.optional(),
  })
  .meta({
    id: 'AttentionQueueStoppedItem',
    description:
      "An item one of whose steps (not a run that observes the item) failed after launch, or whose newest step completed starting no step and ending nothing, or was cancelled while it was live. The item's end or its merge closes it. A newer step closes one that is no failure as it starts; a failure stays until a later step on the item completes or the run is abandoned (`runAbandon`), and is not listed while a restart or resume of it waits or runs. For a failed run whose outcome is unknown, only its resume (`runResume`) or abandon closes it.",
  });

const runFailedItemSchema = z
  .object({
    kind: z.literal('run_failed'),
    ...itemBase,
    /** The failed run, for a timer its newest; `pausedAt` is when it ended. */
    failedIn: z.object({ runId: z.string(), workflow: z.string() }),
    failed: failedRunSchema,
    /**
     * Set when the entry is a timer's failures on no item, one included: the pair that names the
     * timer, how many of its failures are open, and when the first and the newest of them ended.
     * A failure whose restart or resume waits or runs is not counted while it does.
     */
    timer: runTimerSchema
      .extend({
        count: z.number().int().positive(),
        firstFailedAt: z.string(),
        lastFailedAt: z.string(),
      })
      .optional(),
    /** Where the run is started again (`startAgainOf`); absent when its source record is unreadable. */
    restart: restartFromSchema.optional(),
  })
  .meta({
    id: 'AttentionQueueRunFailedItem',
    description:
      "A failed top-level run that no stop shows: one that observes its item, one that failed at launch, or one on no item. Its restart (`runRestart`), its resume (`runResume`) or a run that supersedes it closes it once that completes, and it is not listed while one of them waits or runs; its abandon (`runAbandon`) closes it too. On an item, so does a later step that completes, and the item's end or merge closes one that did not fail at launch. On no item, no other run of its workflow does, but the failures of one timer (`timer`) are one entry: the timer's next run that completes, or abandoning the run the entry names, closes all of them.",
  });

const refusedStartItemSchema = z
  .object({
    kind: z.literal('refused_start'),
    ...itemBase,
    /**
     * A binding start refused as its binding row records it (`bindingRefusalSchema`). A run
     * caused it when `causedBy` names one; when that run is on another item, its stop there shows
     * it too. `binding` names a file whose binding cannot start. While a stop on its item is listed,
     * it shows there instead (`refused` or `limit` when that stop records it, else `refusedStarts`).
     */
    start: refusedStartSchema,
    /**
     * Set when the entry stands for every message one rule of an event source refused for the
     * same `fault` and that names no item. `start` is then the newest of them, and nothing the
     * source wrote about them is on it (`problem`).
     */
    messages: refusedMessagesSchema.optional(),
    /** Why it needs someone, in words (`refusedStartCause`); an older version left it out. */
    cause: z.string().optional(),
  })
  .meta({
    id: 'AttentionQueueRefusedStartItem',
    description:
      'A start that was refused, with why and the fix, that nothing has answered since. `cause` says in words what was refused and why; match on `start`, never on that text. A later run of its workflow on the item closes it, unless an event made it (`standsAlone`), and so does the next start of its rule on the item when a run or a timer (`timer`) made it; other work on the item does not. An end of the item that an operator recorded after it hides it until work opens the item. `startWithdraw` closes it when it is `withdrawable`. `startRetry` starts it again when it is retryable. Any other start that names no item is shown by itself until it is retried, a hand start (`runStart`) only when its caller was answered before it was refused. `startWithdraw` also closes one that names no item, without starting it. With `messages`, the item stands for every message that did not fit the same event binding for the same `fault`: a later message that fits does not close it; `startRetry` with `sameFault` starts the `kept` ones, each once, and `startWithdraw` with `sameFault` closes it.',
  });

const preparationLostItemSchema = z
  .object({
    kind: z.literal('preparation_lost'),
    ...itemBase,
    /**
     * The binding start whose preparer is provably gone: it stays `preparing`, owned by
     * `ownerId`, and nothing prepares it again until `archon start recover-preparation`
     * returns it to pending. `pausedAt` is when the preparation was claimed.
     */
    start: z.object({
      startId: startIdSchema,
      receiptId: z.string(),
      bindingId: z.string(),
      hostId: z.string().nullable(),
      workflow: z.string().nullable(),
      /** The item key the start names, also before a start has made the item. */
      itemKey: z.string().nullable(),
      ownerId: z.string(),
      /** Why the binding does not read, naming what to repair; no drain prepares it until then. */
      unread: z.string().optional(),
    }),
  })
  .meta({
    id: 'AttentionQueuePreparationLostItem',
    description:
      'A binding start whose preparer is provably gone, so nothing prepares it again. `startRecoverPreparation` returns it to pending.',
  });

const unreadableStartItemSchema = z
  .object({
    kind: z.literal('unreadable_start'),
    ...itemBase,
    /**
     * A queued request whose stored launch does not read. Admission keeps queue order, so
     * the `behind` requests queued after it on its resource and host wait until it is
     * withdrawn (`archon start withdraw --start <requestId>`). `pausedAt` is when it was queued.
     */
    start: z.object({
      requestId: z.string(),
      resource: z.string(),
      hostId: z.string(),
      behind: z.number().int().nonnegative(),
    }),
    /**
     * The host's last drain failed (`recordHostDrain`). This item stands for that host's
     * `drain_failed`, since an unreadable request fails every drain of its host. `cause` is the
     * recorded cause and may name other failures of the same drain.
     */
    drainFailed: z.object({ cause: z.string(), failedAt: z.string().datetime() }).optional(),
  })
  .meta({
    id: 'AttentionQueueUnreadableStartItem',
    description:
      "A queued start whose stored launch does not read, which holds up the starts queued behind it, shown in every scope. Withdrawing it (`startWithdraw`) closes it. Every drain of its host fails while it is queued: once one has, `drainFailed` carries that host's recorded failure and this item stands for the host's `drain_failed`; after withdrawing, the operator drains the host again (on the CLI: `archon trigger drain --host`).",
  });

const undrainedStartItemSchema = z
  .object({
    kind: z.literal('undrained_start'),
    ...itemBase,
    /**
     * A queued request on a host no drain of this install covers: it waits until that host
     * drains. `archon trigger drain --host <hostId>` admits it in queue order. On a shared
     * database it may be another machine's, and only its own drain or that command moves it.
     * `blockerRunId` is the run it was queued behind, when a run held it. `pausedAt` is when
     * it was queued.
     */
    start: z.object({
      requestId: z.string(),
      resource: z.string(),
      hostId: z.string(),
      blockerRunId: z.string().nullable(),
    }),
  })
  .meta({
    id: 'AttentionQueueUndrainedStartItem',
    description:
      'A queued start on a host no drain of this install covers. It waits until that host drains, or until the operator drains that host on the machine (on the CLI: `archon trigger drain --host`).',
  });

const unmetHoldItemSchema = z
  .object({
    kind: z.literal('unmet_hold'),
    ...itemBase,
    /** The held item. */
    item: workflowItemSchema,
    /**
     * The condition on it, what it waits for, and why that needs someone (`cause`, and `why` in
     * words). `pausedAt` is when it was set.
     */
    ...unmetHoldSchema.shape,
  })
  .meta({
    id: 'AttentionQueueUnmetHoldItem',
    description:
      'A hold on an item until another item has landed or a pull request has merged, which would wait for good unless someone acts: the awaited item ended without a merge, the pull request was closed without merging, reads of a pull request keep failing, or items wait on each other. `cause` says which, and `why` says it in words. What it keeps starts once it is withdrawn (`holdWithdraw` with its `setId`). It takes no answer, and closes by itself when the wait can end again or has ended, or the held item is closed.',
  });

/**
 * A start waiting for a drain of its host: a binding start not yet prepared, a queued request, or
 * a file-store receipt document that does not read.
 */
const waitingStartSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('trigger'),
    startId: startIdSchema,
    receiptId: z.string(),
    bindingId: z.string(),
    workflow: z.string().nullable(),
    /** The fault that stopped its last preparation, as the start stores it; null when none did. */
    reason: z.string().nullable(),
  }),
  z.object({ kind: z.literal('queued'), requestId: z.string(), resource: z.string() }),
  z.object({ kind: z.literal('damaged_receipt'), document: z.string() }),
]);

const drainFailedItemSchema = z
  .object({
    kind: z.literal('drain_failed'),
    ...itemBase,
    /**
     * A host that could not start work waiting on it: its last drain failed (`recordHostDrain`),
     * or a fault stopped the preparation of a start there (`reason`, `listStartsNotPrepared`),
     * by a drain or by the command that made the start. After a failed drain `starts` are all
     * the starts waiting on the host, else the ones with a reason, at least one: binding starts
     * not yet prepared (what a run end on a replaced engine leaves, or one whose stored row does
     * not read, with `workflow` null) and queued requests. A file-store receipt document that does not read names no receipt or binding,
     * so it is listed as `damaged_receipt` with `document`, its path under the store directory;
     * it fails every host's drain, so it is listed on every host whose drain failed. They wait
     * for the next drain or wake pass. `cause` is the failure as the drain
     * reported it and `failedAt` when the host started failing; both are null when no drain
     * failure is this item's to report, and only its starts say why. The failure of a host with a
     * queued request whose launch does not read is that request's `unreadable_start` to report.
     * `drainWith` drains the host again once the cause is fixed. `pausedAt` is `failedAt`, or
     * when the oldest of `starts` was received.
     */
    host: z.object({
      hostId: z.string(),
      cause: z.string().nullable(),
      failedAt: z.string().datetime().nullable(),
    }),
    starts: z.array(waitingStartSchema).min(1),
    drainWith: z.string(),
  })
  .meta({
    id: 'AttentionQueueDrainFailedItem',
    description:
      'A host that could not start work waiting on it, shown in every scope: its last drain failed, which `cause` names, or a fault stopped the preparation of a start there, which the start names as its `reason`. The starts still wait, and the next drain of the host tries them again; once the cause is fixed, the operator drains it (on the CLI: `archon trigger drain --host`). The failed drain of a host with a queued start whose launch does not read is listed as that `unreadable_start` instead. It takes no answer and closes once a drain of the host does not fail and gets past each reason, or nothing waits there.',
  });

const usageLimitedStartItemSchema = z
  .object({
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
    ...limitCredentialFields,
    resetAt: z.string().datetime(),
    heldBy: z.string(),
  })
  .meta({
    id: 'AttentionQueueUsageLimitedStartItem',
    description:
      "A queued start a provider's usage limit holds. The first drain after `resetAt` decides it again.",
  });

const noWakerItemSchema = z
  .object({
    kind: z.literal('no_waker'),
    ...itemBase,
    /** Every due continuation a wake pass would take, in the order it takes them. */
    continuations: z.array(
      z.object({ runId: z.string(), workflow: z.string(), project: projectRefSchema.nullable() })
    ),
    /**
     * Every event binding a watcher would read (one without a fault, of a source with
     * `observe`) and every trigger file with `clock` or `attention` that reads. Empty while a
     * process that watches events runs, such as `archon serve --no-wake`.
     */
    rules: z.array(
      z.object({ sourceInstanceId: z.string(), bindingId: z.string(), file: z.string() })
    ),
    /**
     * The starts waiting on the hosts this install drains, at most 100 binding starts of each
     * host. Empty while a process that watches events runs, since it drains them, or while a run is
     * live, since its end does. A queued start is listed only when a drain would admit it now
     * (`listDrainableStarts`). A binding start a hold keeps is left out, and so is any start
     * `drain_failed` lists: each on a host whose last drain failed, and one with a `reason`.
     */
    starts: z.array(waitingStartSchema),
    /** When the gone watch or server last recorded a pass; null when none is recorded. */
    lastPass: z.string().nullable(),
    /** The commands that start a waker on this install's store. */
    wakeWith: z.array(z.string()).min(1),
  })
  .meta({
    id: 'AttentionQueueNoWakerItem',
    description:
      'Work only a waker moves, while none runs on this install: `continuations` that are due, event, clock and attention `rules` nothing runs and `starts` nothing drains. At least one of the three is not empty. Starting a waker closes it: the operator runs one of the `wakeWith` commands on the machine.',
  });

const unreadTriggerFilesItemSchema = z
  .object({
    kind: z.literal('unread_trigger_files'),
    ...itemBase,
    /**
     * Every trigger file with `on`, `clock` or `attention` in `ARCHON_HOME/triggers` that does
     * not read, or the directory itself when it cannot be listed: the file, why, and its fix. Each refuses only the starts it would make; a run whose end it may bind records it
     * on its stop (`handOffIncomplete`).
     */
    files: z.array(triggerFileReportSchema).min(1),
  })
  .meta({
    id: 'AttentionQueueUnreadTriggerFilesItem',
    description:
      'Trigger files with `on`, `clock` or `attention` that do not read, each refusing only the starts it would make. It closes once each file is fixed or removed.',
  });

const overdueClockItemSchema = z
  .object({
    kind: z.literal('overdue_clock'),
    ...itemBase,
    rules: z.array(overdueClockRuleSchema).min(1),
    /** Whether a process that watches events runs now, so that starting one is not the fix. */
    watched: z.boolean(),
    /** The commands that start a process which starts these times, on this install's store. */
    startWith: z.array(z.string()).min(1),
  })
  .meta({
    id: 'AttentionQueueOverdueClockItem',
    description:
      'Clock times that passed without a start. A running watcher starts the last one of each rule, late; the item closes once each has a start, or its file is changed or removed.',
  });

const wakeJobFailingItemSchema = z
  .object({
    kind: z.literal('wake_job_failing'),
    ...itemBase,
    /** `failing`: no wake pass succeeds. `stopped`: the watcher is gone and none was started again. */
    state: z.enum(['failing', 'stopped']),
    /** The first failure since a wake pass last succeeded, or when the gone watcher was last seen. */
    since: z.string(),
    /** Why the latest pass or watcher failed; null when `stopped`. */
    cause: z.string().nullable(),
    /** The command that says how the job's last run ended. */
    showWith: z.string(),
  })
  .meta({
    id: 'AttentionQueueWakeJobFailingItem',
    description:
      'The installed wake job has failed for five minutes or more, or its watcher is gone and the scheduler started none in its place, while no other waker is known to pass. Paused work may not continue. It closes once a wake pass succeeds or the job is removed.',
  });

const eventSourcesItemSchema = z
  .object({
    kind: z.literal('event_sources'),
    ...itemBase,
    /**
     * Each owned event source or binding file that does not load as it is, and each
     * hand-written sources file the install still names, which Archon no longer reads: the
     * file, why, and the command that fixes it. A file with an earlier good version keeps
     * running that one in the watchers that had loaded it; every other source and binding runs.
     */
    files: z.array(triggerFileReportSchema).min(1),
  })
  .meta({
    id: 'AttentionQueueEventSourcesItem',
    description:
      'Event source and binding files that do not load, or an old sources file the install still names. It closes once each file loads or is removed, or the old file is moved.',
  });

const containerLeakedItemSchema = z
  .object({
    kind: z.literal('container_leaked'),
    ...itemBase,
    /**
     * A managed container whose removal failed after its retries and that is still recorded
     * active: the run it was prepared for (null when its record names none), which has ended,
     * and the container. `pausedAt` is when the last removal failed.
     * `workflow release-container` retries the removal, and the item closes once the
     * container is removed, by that or by a cleanup.
     */
    leakedBy: z.object({ runId: z.string(), workflow: z.string() }).nullable(),
    container: z.object({ envId: z.string(), name: z.string().nullable() }),
    /** The last removal failure, as Docker reported it. */
    error: z.string(),
  })
  .meta({
    id: 'AttentionQueueContainerLeakedItem',
    description:
      'A managed container an ended run left because its removal failed. `runReleaseContainer` retries the removal; it closes once the container is removed.',
  });

const processesLeftItemSchema = z
  .object({
    kind: z.literal('processes_left'),
    ...itemBase,
    /**
     * `processes`: an ended run, and the processes still running that carry its id; `pausedAt`
     * is when the run ended. The id is inherited, so a process somebody else started from one of
     * them can be among them. `unreadable`: why the last search for such processes failed, since
     * `pausedAt`.
     */
    found: z.discriminatedUnion('state', [
      z.object({
        state: z.literal('processes'),
        run: z.object({ runId: z.string(), workflow: z.string() }),
        processes: z
          .array(
            z.object({
              pid: z.number().int().positive(),
              startedAt: z.string(),
              /** Its command line, with credentials masked and cut when it is long. */
              command: z.string(),
              cwd: z.string().nullable(),
            })
          )
          .min(1),
      }),
      z.object({ state: z.literal('unreadable'), reason: z.string() }),
    ]),
  })
  .meta({
    id: 'AttentionQueueProcessesLeftItem',
    description:
      'Processes that an agent of an ended run started and left running. Archon ends none by itself: `runEndProcesses` ends them, and the item closes once they are gone. Or why Archon could not look for them.',
  });

/**
 * One queue item. `kind` says what it is; each kind's meaning, and what closes it, is its
 * variant's `description`. Whether a kind takes an answer is core's rule (`kindTakesAnswer`).
 *
 * `run` is the run that holds the item. A usage-limit wait, a stall and an
 * unreadable pause are always a run. An ask may have none: then nothing is paused on
 * it, and its `ref` is all that names it.
 */
const attentionQueueItemKinds = z.discriminatedUnion('kind', [
  askItemSchema,
  usageLimitItemSchema,
  stalledItemSchema,
  unreadableItemSchema,
  ownerLostItemSchema,
  ownerElsewhereItemSchema,
  stoppingItemSchema,
  overdueWaitItemSchema,
  stoppedItemSchema,
  runFailedItemSchema,
  refusedStartItemSchema,
  preparationLostItemSchema,
  unreadableStartItemSchema,
  undrainedStartItemSchema,
  unmetHoldItemSchema,
  drainFailedItemSchema,
  usageLimitedStartItemSchema,
  noWakerItemSchema,
  unreadTriggerFilesItemSchema,
  overdueClockItemSchema,
  wakeJobFailingItemSchema,
  eventSourcesItemSchema,
  containerLeakedItemSchema,
  processesLeftItemSchema,
]);
/** Named, so every API schema that holds an item refers to one component. */
export const attentionQueueItemSchema = attentionQueueItemKinds.meta({ id: 'AttentionQueueItem' });
export type AttentionQueueItem = z.infer<typeof attentionQueueItemSchema>;

/**
 * Each kind of item, by its `kind`, for a schema that admits only some of them. Checked
 * against the union above: a kind missing here, one the union lacks, or a schema under the
 * wrong kind fails the type-check.
 */
export const attentionQueueItemVariants = {
  ask: askItemSchema,
  usage_limit: usageLimitItemSchema,
  stalled: stalledItemSchema,
  unreadable: unreadableItemSchema,
  owner_lost: ownerLostItemSchema,
  owner_elsewhere: ownerElsewhereItemSchema,
  stopping: stoppingItemSchema,
  overdue_wait: overdueWaitItemSchema,
  stopped: stoppedItemSchema,
  run_failed: runFailedItemSchema,
  refused_start: refusedStartItemSchema,
  preparation_lost: preparationLostItemSchema,
  unreadable_start: unreadableStartItemSchema,
  undrained_start: undrainedStartItemSchema,
  unmet_hold: unmetHoldItemSchema,
  drain_failed: drainFailedItemSchema,
  usage_limited_start: usageLimitedStartItemSchema,
  no_waker: noWakerItemSchema,
  unread_trigger_files: unreadTriggerFilesItemSchema,
  overdue_clock: overdueClockItemSchema,
  wake_job_failing: wakeJobFailingItemSchema,
  event_sources: eventSourcesItemSchema,
  container_leaked: containerLeakedItemSchema,
  processes_left: processesLeftItemSchema,
} satisfies {
  [Kind in AttentionQueueItem['kind']]: z.ZodType<Extract<AttentionQueueItem, { kind: Kind }>>;
};

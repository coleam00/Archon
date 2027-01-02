import { refusedResumeSchema } from '@archon/workflows/failed-run-way-on';
import { attentionDegradedSchema } from '@archon/workflows/schemas/attention-degraded';
import { instantSchema } from '@archon/workflows/schemas/instant';
import { operatorPauseSchema } from '@archon/workflows/schemas/operator-pause';
import {
  runStopRequestSchema,
  STOP_REQUEST_METADATA_KEY,
} from '@archon/workflows/schemas/run-stop-request';
import {
  reportedOpenRestartSchema,
  reportedRunRepairSchema,
} from '@archon/workflows/schemas/start-acceptance';
import { awaitingExecutionSchema } from '@archon/workflows/schemas/start-executor';
import { START_WAIT_METADATA_KEY, startWaitSchema } from '@archon/workflows/schemas/start-wait';
import { SUBRUN_METADATA_KEYS } from '@archon/workflows/schemas/run-metadata';
import { runCostMetadataShape } from '@archon/workflows/schemas/run-usage';
import {
  toolCallAttentionArraySchema,
  TOOL_CALL_ATTENTION_METADATA_KEY,
} from '@archon/workflows/schemas/workflow-run';
import {
  runNodeStateSchema,
  terminalRecordSchema,
} from '@archon/workflows/schemas/terminal-record';
import { providerEventRecordSchema as engineProviderEventRecordSchema } from '@archon/workflows/schemas/provider-event';
import { z } from '@hono/zod-openapi';
import { pageLimitSchema } from './common.schemas';
import { loopRoundSchema } from '@archon/workflows/schemas/loop-rounds';
import { runProgressSchema as engineRunProgressSchema } from '@archon/workflows/schemas/run-progress';
import { openAttentionQueueCountsSchema } from '@archon/workflows/attention-counts';
import { attentionQueueItemSchema } from '@archon/workflows/attention-queue';
import { itemOpenWaitSchema, itemReadSchema } from '@archon/workflows/item-read';
import { subRunSchema } from '@archon/workflows/sub-runs';
import { runUsageReportSchema } from '@archon/workflows/schemas/run-usage-report';
import { RUN_RECORDS_MAX, runRecordSchema } from '@archon/workflows/run-records';
import { ITEM_STANDING_STATES } from '@archon/workflows/item-standing';
import { packGraphSchema } from '@archon/workflows/pack-graph';
import { packGraphNodeSchema } from '@archon/workflows/pack-graph-nodes';
import {
  attentionWatchLevelSchema,
  classifiedAttentionStreamLineSchema,
} from '@archon/workflows/attention-needs';
import {
  workflowLoadErrorSchema as engineWorkflowLoadErrorSchema,
  workflowSourceSchema as engineWorkflowSourceSchema,
} from '@archon/workflows/schemas/workflow';
import {
  createRunAttentionSchema,
  failedResumeRefusalSchema,
  workflowRunSchema as engineWorkflowRunSchema,
  workflowRunOutcomeSchema as engineWorkflowRunOutcomeSchema,
  workflowRunStatusSchema as engineWorkflowRunStatusSchema,
  workflowWaitContextSchema as engineWorkflowWaitContextSchema,
  RUN_STOP_REASON_METADATA_KEY,
} from '@archon/workflows/schemas/workflow-run';
import {
  CANCELLED_BY_NODE_METADATA_KEY,
  cancelledByNodeMetadataSchema as engineCancelledByNodeMetadataSchema,
  runStopReasonSchema as engineRunStopReasonSchema,
} from '@archon/workflows/schemas/run-terminal-reason';
import { nodeCostScopeSchema } from '@archon/workflows/schemas/node-execution';
import { workflowEventRowSchema } from '@archon/core/schemas/workflow-event';
import { WORKFLOW_EVENT_TYPES } from '@archon/workflows/store';
import {
  dashboardWorkflowRunSchema as coreDashboardWorkflowRunSchema,
  runOwnerObservationSchema,
} from '@archon/core/schemas/workflow-run';

/** A workflow load error entry returned in GET /api/workflows `errors` field. */
export const workflowLoadErrorSchema = engineWorkflowLoadErrorSchema.meta({
  id: 'WorkflowLoadError',
});

/**
 * Workflow source — project-defined, bundled default, or home-scoped (global).
 * Precedence for same-named entries: `bundled` < `global` < `project`.
 */
export const workflowSourceSchema = engineWorkflowSourceSchema.meta({ id: 'WorkflowSource' });

// =========================================================================
// Workflow run schemas
// =========================================================================

/** Workflow run status values, owned by the engine. */
export const workflowRunStatusSchema = engineWorkflowRunStatusSchema.meta({
  id: 'WorkflowRunStatus',
});

/** Workflow-authored verdict, independent from lifecycle status. */
export const workflowRunOutcomeSchema = engineWorkflowRunOutcomeSchema
  .nullable()
  .openapi('WorkflowRunOutcome');

/** Persisted durable-wait cursor exposed to API clients without erasing its discriminants. */
export const workflowWaitContextSchema = engineWorkflowWaitContextSchema.meta({
  id: 'WorkflowWaitContext',
});

/** Why a run stopped, as the engine recorded it on the run row. */
export const runStopReasonSchema = engineRunStopReasonSchema.meta({ id: 'RunStopReason' });

/** The run's own `cancel:` node that ended it, and its reason, as recorded on the run row. */
export const cancelledByNodeMetadataSchema = engineCancelledByNodeMetadataSchema.meta({
  id: 'CancelledByNodeMetadata',
});

/** Run metadata stays open-ended; what the engine owns in it is typed. */
export const workflowRunMetadataSchema = z
  .object({
    [SUBRUN_METADATA_KEYS.inputs]: z.record(z.string(), z.string()).optional().openapi({
      description:
        "The run's resolved inputs, as canonical text by name. A list response omits them; the run detail returns them.",
    }),
    [SUBRUN_METADATA_KEYS.inputsValues]: z.record(z.string(), z.unknown()).optional().openapi({
      description:
        "The run's logical input values, when any is non-string. A list response omits them; the run detail returns them.",
    }),
    [TOOL_CALL_ATTENTION_METADATA_KEY]: toolCallAttentionArraySchema.optional(),
    wait: workflowWaitContextSchema.optional(),
    [RUN_STOP_REASON_METADATA_KEY]: runStopReasonSchema.optional(),
    [STOP_REQUEST_METADATA_KEY]: runStopRequestSchema.optional().openapi({
      description:
        'The stored record of a cancel, which an ended run may keep. Read `stop_request` to know whether the run is stopping.',
    }),
    [CANCELLED_BY_NODE_METADATA_KEY]: cancelledByNodeMetadataSchema.optional(),
    [START_WAIT_METADATA_KEY]: startWaitSchema.optional(),
    ...runCostMetadataShape,
  })
  .catchall(z.unknown())
  .openapi('WorkflowRunMetadata');

/** Run metadata as a list serves it: the input payloads left out. */
export const workflowRunMetadataSummarySchema = workflowRunMetadataSchema
  .omit({
    [SUBRUN_METADATA_KEYS.inputs]: true,
    [SUBRUN_METADATA_KEYS.inputsValues]: true,
  })
  .openapi('WorkflowRunMetadataSummary');

export const RUN_ATTENTION_SCHEMA_NAME = 'RunAttention';
export const runAttentionSchema = createRunAttentionSchema(z.string().datetime()).openapi(
  RUN_ATTENTION_SCHEMA_NAME
);
// OpenAPI 3.0's union null arm needs an explicit type or generated clients erase the entire union.
const nullableRunAttentionSchema = z.union([runAttentionSchema, z.literal(null)]).openapi({
  anyOf: [
    { $ref: `#/components/schemas/${RUN_ATTENTION_SCHEMA_NAME}` },
    { type: 'object', nullable: true, enum: [null] },
  ],
});

const ownerObservationSchema = runOwnerObservationSchema.nullable().openapi({
  description:
    "What this server observes about the run's execution owner while its state needs one (running, paused after it was asked to stop, or paused on a sub-run that runs in its process), by the rule `archon workflow wait` uses for `owner_lost`: `reachable` (an owner answers), `unreachable` (the recorded owner is on this server's host and user and nothing answers; the stored status is unchanged and abandoning the run is the operator's call), `unknown` (this server cannot observe the owner: another host or user, no recorded owner, or no answer in time). Null when the run needs no owner now (an ordinary pause, a pending or ended run). Observed per request; never stored.",
});

export const awaitingExecutionFieldSchema = awaitingExecutionSchema.nullable().openapi({
  description:
    'Set while a pending run is admitted and its execution has not begun: its worktree and setup are being prepared. `state` is what this server observes of the process that does so: `starting` (it answers), `unowned` (no process does; `archon start execute <requestId> --host <hostId>` runs it once) or `unknown`. Null for any other run. Observed per request; never stored.',
});

const suppliedInputsFieldSchema = z.record(z.string(), z.string()).openapi({
  description:
    "The inputs the run was invoked with (`--input`, `runStart`'s `inputs`, a parent's `with:`), as text by name: not the pack settings and declared defaults `metadata.inputs` also holds. What re-running the run supplies again; an input declared `from: message` holds the run's message, so send that input or the message, not both. Empty for a run started before runs recorded it.",
});

const eventWaitRefFieldSchema = z.string().nullable().openapi({
  description:
    'The ref of the event wait the run is paused at: what `POST /api/wait/signal` and `archon workflow signal --ref` take. Null when the run is not paused at an event wait. Derived from the run row.',
});

const operatorPauseFieldSchema = operatorPauseSchema
  .extend({
    who: z.string().openapi({
      description:
        'Who asked and through which surface, in the words every Archon surface uses; the surface alone when nobody is named. For display: `requested` holds the fields.',
    }),
  })
  .nullable()
  .openapi({
    description:
      "An operator's pause (`archon workflow pause`): `requested` while the run still runs the nodes, loop rounds and list items it had started and pauses once they finish, `paused` once it stopped, with who asked, through which surface and when. Null when the run is in neither. Derived from the run row; a resume ends it.",
  });

const stopRequestFieldSchema = runStopRequestSchema.nullable().openapi({
  description:
    'Set while the run is stopping: it was asked to stop (`runCancel`, or `runAbandon` of a run above it) and its executor has not recorded it cancelled yet, with when and who asked. A stopping run may read running or paused; it asks nothing and takes no answer. Null otherwise. Derived from the run row; a resume ends it.',
});

const resumeRefusalFieldSchema = failedResumeRefusalSchema.nullable().openapi({
  description:
    "Why the run cannot be resumed. Every read says what the run's record alone refuses: `files_retired` (retention retired its files), `source_unavailable` (it failed because its workflow source could not be used) or `no_checkout` (it has no checkout, as a run that failed before its checkout was prepared). `GET /api/workflows/runs/{runId}` gives a failed run the answer of `failed.resumeRefusal` on its attention item, which also covers a checkout that is gone and a resume that would only fail again; a list does not read that. Null when nothing read refuses one; a resume still checks the run's status, owner, waits and source.",
});

const displayedOutcomeFieldSchema = z.string().nullable().openapi({
  description:
    'The outcome to show for the run: `succeeded` or `failed` for the boolean form, or a named outcome. A run completed by an Archon from before `completed_outcome` shows its `outcome`. Null for a run that did not complete or declared no outcome. Derived from the run row.',
});

/** A workflow run record (wire shape with ISO string dates). */
export const workflowRunSchema = engineWorkflowRunSchema
  .extend({
    outcome: workflowRunOutcomeSchema,
    metadata: workflowRunMetadataSchema,
    supplied_inputs: suppliedInputsFieldSchema,
    attention: nullableRunAttentionSchema,
    operator_pause: operatorPauseFieldSchema,
    stop_request: stopRequestFieldSchema,
    event_wait_ref: eventWaitRefFieldSchema,
    resume_refusal: resumeRefusalFieldSchema,
    displayed_outcome: displayedOutcomeFieldSchema,
    started_at: z.string(),
    active_phase_started_at: z.string().nullable(),
    completed_at: z.string().nullable(),
    last_activity_at: z.string().nullable(),
  })
  .openapi('WorkflowRun');

/** A workflow run as a list serves it: input payloads and supplied inputs are omitted. */
export const workflowRunSummarySchema = workflowRunSchema
  .omit({ supplied_inputs: true })
  .extend({ metadata: workflowRunMetadataSummarySchema })
  .openapi('WorkflowRunSummary');

/** GET /api/workflows/runs response: each run without its input payloads. */
export const workflowRunListResponseSchema = z
  .object({ runs: z.array(workflowRunSummarySchema) })
  .openapi('WorkflowRunListResponse');

/**
 * Every event type this Archon writes: the engine's closed list. Registered beside the routes
 * rather than referenced from `WorkflowEvent`, whose `event_type` stays a plain string because
 * a row an older Archon wrote keeps a type that may have left this list.
 */
export const workflowEventTypeSchema = z.enum(WORKFLOW_EVENT_TYPES);

/** A workflow event record (wire shape). */
export const workflowEventSchema = workflowEventRowSchema
  .extend({
    created_at: z.string().datetime(),
    cost_scope: nodeCostScopeSchema.optional().openapi({
      description:
        "What `data.cost_usd` measures, by the engine's rule: `own` is the node's own spend; `total` restates spend other rows of the run carry. Present only on rows with a `cost_usd`.",
    }),
    rerun_text: z.string().optional().openapi({
      description:
        'An operator request to do finished steps again, in one line: the steps, who asked, through which surface, when and why. For display: `data` holds the fields. Present only on `workflow_rerun_requested` rows.',
    }),
    operator_message: z.string().optional().openapi({
      description:
        "An `operator_message` row in the engine's words, without the message's text: the step, who sent it and what became of it. Absent on every other row.",
    }),
  })
  .openapi('WorkflowEvent');

/** GET /api/workflows/runs/records query: `runId` repeated once per run. */
export const runRecordsQuerySchema = z.object({
  runId: z
    .union([z.string().min(1), z.array(z.string().min(1)).min(1).max(RUN_RECORDS_MAX)])
    .openapi({ description: 'A run id; repeat `runId` once per run, at most 100.' }),
  outputKey: z
    .union([z.string().min(1), z.array(z.string().min(1))])
    .optional()
    .openapi({
      description:
        "Keep only this top-level field of each node's structured output; repeat once per field. Absent: outputs whole.",
    }),
  resultKey: z
    .union([z.string().min(1), z.array(z.string().min(1))])
    .optional()
    .openapi({
      description:
        "Keep only this top-level field of the run's result; repeat once per field. Absent: the result whole.",
    }),
});

/** GET /api/workflows/runs/records response. */
export const runRecordsResponseSchema = z
  .object({
    /** One record per run read, in the order asked. */
    records: z.array(runRecordSchema.meta({ id: 'RunRecord' })),
    /** The ids no run has. */
    missing: z.array(z.string()),
    /** The runs whose events did not fold into a record, with why. */
    unreadable: z.array(z.object({ id: z.string(), error: z.string() })),
  })
  .meta({ id: 'RunRecords' });

const runCurrentItemSchema = z
  .object({
    questions: z.array(z.object({ message: z.string() })),
    waits: z.array(
      itemOpenWaitSchema.pick({
        event: true,
        about: true,
        workflow: true,
        deadline: true,
        overdue: true,
      })
    ),
  })
  .openapi('RunCurrentItem');

/** GET /api/workflows/runs/:runId response. */
export const workflowRunDetailSchema = z
  .object({
    run: workflowRunSchema.extend({
      platform_type: z.string().nullable().openapi({
        description:
          "The platform of the run's own conversation (`web`, `cli`, ...), the same value the dashboard listing serves. Null when the run has no conversation.",
      }),
      worker_platform_id: z.string().optional(),
      parent_platform_id: z.string().optional(),
      conversation_platform_id: z.string().nullable(),
      owner_observation: ownerObservationSchema,
      awaiting_execution: awaitingExecutionFieldSchema,
      attention_items: z.array(attentionQueueItemSchema).openapi({
        description:
          'The attention items this run itself holds, as `GET /api/runs/attention` serves them. They say what `attention`, the pause its row records, does not: that no host resumes the run, or that its owner is gone. Empty when it holds none; an item of a sub-run is on the sub-run.',
      }),
      terminal_record: terminalRecordSchema.nullable(),
      continued_from_run_id: z.string().nullable().openapi({
        description:
          'The predecessor when this run explicitly adopted a run in the same project. Null for supersession, a missing predecessor, or another project.',
      }),
      adopted_by: z.array(z.string()).openapi({
        description:
          'Ids of the runs in the same project that adopted this run, oldest first. Supersessions are not listed.',
      }),
      sub_runs: z.array(subRunSchema).nullable().openapi({
        description:
          'Every run this one started directly, finished or not, oldest first. Null when they could not be read.',
      }),
      current_item: runCurrentItemSchema.nullable().openapi({
        description:
          "The item's currently open asks and waits, read live rather than from this run's terminal history. Null when the run is on no item.",
      }),
      open_restart: reportedOpenRestartSchema.optional().openapi({
        description:
          "The run's restart that waits or runs now, which abandoning the run leaves alone; `withdrawCommand` drops it while it waits. Absent when none is open.",
      }),
      repair: reportedRunRepairSchema.nullable().openapi({
        description:
          "What does a failed run's work again, or waits to, by the rule that holds the run back from attention: a live run (`by: run`), a start that supersedes a run of the same failure and has no run yet (`by: start`; its `withdrawCommand` drops it), or the open restart (`by: restart`) of run `of`, which is this run or another run of the same failure. Null when nothing does, and for a run that is not failed.",
      }),
      refused_resume: refusedResumeSchema.nullable().openapi({
        description:
          "What a failed run that cannot be resumed (`resume_refusal`) says of itself: `lines` give the reason and the way on, in the words attention uses, for an operator to read. They do not name what already does the work again; `repair` does. `restartable` is true when the way on is a restart from the run's record (`POST /api/run/restart`). Null for a run that is not failed or can be resumed.",
      }),
      failure_closed: z.string().nullable().openapi({
        description:
          'The sentence that nothing is left to do for a failed run, by the rule that keeps its failure out of attention, for an operator to read; a resume would do finished work again. Null while something is left to do, and for a run that is not failed. The `lines` of `refused_resume` hold it too.',
      }),
      stop_facts_lines: z.array(z.string()).openapi({
        description:
          'What is beside a failed run, in the words attention uses, for an operator to read: what else failed or was refused in its project around then, the run that caused it with what it handed over, and what of this could not be read. `runGet` gives the same facts as data (`stopFacts`). Empty when nothing is beside it, and for a run that is not failed.',
      }),
      usage: runUsageReportSchema,
      nodes: z.array(runNodeStateSchema).openapi({
        description:
          "The engine's node states: the engine fold over the run's recorded events, also once the run has ended, so a terminal record saved under an older rule does not override it. A loop body node holds its latest round.",
      }),
      loop_rounds: z.array(loopRoundSchema).optional().openapi({
        description:
          'Each round of each loop_group the run has entered, in order: the body nodes it reached, with state, timing and output. Absent when the run ran no loop.',
      }),
      known_paths: z
        .array(
          z.object({
            kind: z.enum(['worktree', 'run_artifacts', 'artifact_runs', 'workflow_source']),
            path: z.string(),
          })
        )
        .openapi({
          description:
            "Directories the run's record names, for display only: derived per request and never stored, so a client can shorten them in the run log. `worktree` is the run's working path, `run_artifacts` its artifacts directory, `artifact_runs` the directory that holds the artifacts of the project's runs, and `workflow_source` its captured workflow source. A kind is absent when the run does not record that directory.",
        }),
    }),
    events: z.array(workflowEventSchema),
  })
  .openapi('WorkflowRunDetail');

/**
 * One provider event as the engine recorded it: the provider's object in the engine
 * envelope, with its run and node. Derived from the engine schema the store validates
 * against, so the served shape cannot drift from the persisted one.
 */
export const providerEventRecordSchema = engineProviderEventRecordSchema.meta({
  id: 'ProviderEventRecord',
});

/** GET /api/workflows/runs/:runId/provider-events query. */
export const providerEventsQuerySchema = z
  .object({
    step: z.string().min(1).optional().openapi({
      description: 'Only this node (its persisted step name).',
    }),
    attemptId: z.string().min(1).optional().openapi({
      description: 'Cursor attempt. Requires `step` and `afterSeq`.',
    }),
    afterSeq: z.coerce.number().int().nonnegative().optional().openapi({
      description:
        "Cursor seq: return the attempt's events after it and every later attempt's. Requires `step` and `attemptId`.",
    }),
  })
  .refine(q => (q.attemptId === undefined) === (q.afterSeq === undefined), {
    message: 'attemptId and afterSeq must be given together',
  })
  .refine(q => q.attemptId === undefined || q.step !== undefined, {
    message: 'a cursor needs step',
  });

/** GET /api/workflows/runs/:runId/provider-events response. */
export const providerEventsResponseSchema = z
  .object({ events: z.array(providerEventRecordSchema) })
  .openapi('ProviderEventsResponse');

export const runProgressSchema = engineRunProgressSchema.meta({
  id: 'RunProgress',
  description:
    'What an active run is doing: its steps, when it last recorded anything (the later of its heartbeat and its newest event), its last agent message and its branch.',
});

/** Dashboard enriched workflow run (wire shape with ISO string dates). */
export const dashboardWorkflowRunSchema = coreDashboardWorkflowRunSchema
  .extend({
    metadata: workflowRunMetadataSchema,
    supplied_inputs: suppliedInputsFieldSchema,
    attention: nullableRunAttentionSchema,
    operator_pause: operatorPauseFieldSchema,
    stop_request: stopRequestFieldSchema,
    event_wait_ref: eventWaitRefFieldSchema,
    resume_refusal: resumeRefusalFieldSchema,
    displayed_outcome: displayedOutcomeFieldSchema,
    owner_observation: ownerObservationSchema,
    /**
     * Null for a run that is not running or paused, on the attention list, and for a run
     * whose node records could not be read.
     */
    progress: runProgressSchema.nullable(),
    started_at: z.string(),
    active_phase_started_at: z.string().nullable(),
    completed_at: z.string().nullable(),
    last_activity_at: z.string().nullable(),
  })
  .openapi('DashboardWorkflowRun');

/** A dashboard run as a list serves it: input payloads and supplied inputs are omitted. */
export const dashboardWorkflowRunSummarySchema = dashboardWorkflowRunSchema
  .omit({ supplied_inputs: true })
  .extend({ metadata: workflowRunMetadataSummarySchema })
  .openapi('DashboardWorkflowRunSummary');

/**
 * GET /api/runs/attention query. A server has no working directory, so without
 * `project` the queue is install-wide; `all=true` says so explicitly. `label` repeats.
 */
export const attentionQueueQuerySchema = z.object({
  project: z.string().optional(),
  all: z.enum(['true', 'false']).optional(),
  label: z.union([z.string(), z.array(z.string())]).optional(),
  sort: z.string().optional(),
  countBy: z.string().optional(),
});

/** GET /api/runs/attention/stream query: the list query without its ordering and counting. */
export const attentionStreamQuerySchema = attentionQueueQuerySchema
  .pick({ project: true, all: true, label: true })
  .extend({
    /**
     * How much of the stream to send; `protocol`, every line, when absent. `quiet` is what
     * `--watch` writes and `notices` what `--watch --notices` writes.
     */
    level: attentionWatchLevelSchema.optional(),
  });

/**
 * One GET /api/runs/attention/stream event's data: the `--watch --json` line, with what
 * it asks of its reader in `needs`.
 */
export const attentionStreamLineResponseSchema = classifiedAttentionStreamLineSchema.meta({
  id: 'AttentionStreamLine',
});

/**
 * GET /api/runs/attention list response. `items` is the queue; `runs` holds the paused runs that
 * hold them as dashboard rows for the console.
 */
export const runsNeedingAttentionResponseSchema = z
  .object({
    runs: z.array(dashboardWorkflowRunSchema),
    items: z.array(attentionQueueItemSchema),
    /**
     * Each listed item's ref the caller may not answer, with the reason, by the rule the
     * answer route enforces. A ref absent here is one the caller may answer.
     */
    answerRefusals: z.record(z.string(), z.string()),
    /**
     * Each listed stall and each item no run holds, by ref: the lines `archon workflow attention` prints
     * under its heading, the next step included.
     */
    lines: z.record(z.string(), z.array(z.string())),
    degraded: z.array(attentionDegradedSchema).optional(),
  })
  .openapi('RunsNeedingAttentionResponse');

/** GET /api/runs/attention response when `countBy` is given. */
export const attentionQueueCountsResponseSchema = z
  .object({
    counts: openAttentionQueueCountsSchema.meta({ id: 'AttentionQueueCounts' }),
    degraded: z.array(attentionDegradedSchema).optional(),
  })
  .openapi('AttentionQueueCountsResponse');

/**
 * GET /api/items query. `project` names the project as the attention queue's `project`
 * does: a project id, a project name or a project key. `key` is a query parameter
 * rather than a path segment because an item key is free text and may hold `/`.
 */
export const itemReadQuerySchema = z.object({
  project: z.string().min(1),
  key: z.string().min(1),
});

/** GET /api/packs/{pack}/graph response: the pack's stages and run-ended arrows. */
export const packGraphResponseSchema = packGraphSchema.meta({ id: 'PackGraph' });

/** GET /api/workflows/runs/{runId}/graph response: the nodes of the workflow the run ran. */
export const workflowRunGraphResponseSchema = z
  .object({ nodes: z.array(packGraphNodeSchema) })
  .openapi('WorkflowRunGraph');

/** GET /api/items response: the item, its runs, open questions and answers. */
export const itemReadResponseSchema = itemReadSchema.meta({ id: 'ItemRead' });

/**
 * GET /api/items/window query: the project as for GET /api/items, and either a window
 * (`since`, `until` in `archon metrics` syntax) or the `after` cursor a page returned.
 */
export const itemWindowQuerySchema = z.object({
  project: z.string().min(1),
  since: z.string().min(1).optional(),
  until: z.string().min(1).optional(),
  limit: z.coerce.number().int().optional(),
  after: z.string().min(1).optional(),
  states: z
    .string()
    .min(1)
    .transform(text => text.split(','))
    .pipe(z.array(z.enum(ITEM_STANDING_STATES)))
    .optional()
    .openapi({
      description:
        'Keep only the items whose standing.state is one of these, comma-separated (running, waiting, queued, failed, stopped, done, resting). With it the page comes most recently active first and the answer carries totals per state. Name it on every page; the cursor does not carry it.',
    }),
  pack: z.string().min(1).optional().openapi({
    description:
      'Keep only the items that count for this pack (standing.pack), by pack key. Ordered and counted as with states. Name it on every page.',
  }),
  all: z.enum(['true', 'false']).optional().openapi({
    description:
      'true answers every item of the window in one answer, with next null. With states or pack, each page places every item of the window again, so a reader that wants them all reads them this way to place each once. Not with after or limit.',
  }),
});

/** A single artifact file listed by GET /api/runs/:runId/artifacts. */
export const artifactFileSchema = z
  .object({
    path: z.string(),
    size: z.number().int().nonnegative(),
    modifiedAt: z.string(),
  })
  .openapi('ArtifactFile');

/** GET /api/runs/:runId/artifacts response. */
export const listArtifactsResponseSchema = z
  .object({
    files: z.array(artifactFileSchema),
    unreadable: z.array(z.string()).openapi({
      description:
        'Paths relative to the artifacts directory that could not be read, so whatever they hold is missing from `files`. An empty string is the artifacts directory itself.',
    }),
  })
  .openapi('ListArtifactsResponse');

/** GET /api/dashboard/runs query params. */
export const dashboardRunsQuerySchema = z.object({
  status: z
    .string()
    .transform(text => text.split(','))
    .pipe(z.tuple([workflowRunStatusSchema], workflowRunStatusSchema))
    .optional()
    .openapi({
      description: `Keep only the runs in one of these statuses, comma-separated (${workflowRunStatusSchema.options.join(', ')}). The counts per status ignore it.`,
    }),
  codebaseId: z.string().optional(),
  search: z.string().optional().openapi({
    description:
      'Keep only the runs whose workflow name, message, project name, item key or item title contains this text, or whose id starts with it. Every character is literal; the case of ASCII letters is ignored.',
  }),
  after: instantSchema.optional(),
  before: instantSchema.optional(),
  endedAfter: instantSchema.optional().openapi({
    description: 'Keep only the runs that ended at or after this time, an ISO date.',
  }),
  limit: pageLimitSchema({ fallback: 50, max: 200 }),
  offset: z.coerce.number().int().min(0).default(0),
});

/** GET /api/workflows/runs query params. */
export const workflowRunsQuerySchema = z.object({
  conversationId: z.string().optional(),
  status: workflowRunStatusSchema.optional(),
  codebaseId: z.string().optional(),
  limit: pageLimitSchema({ fallback: 50, max: 200 }),
  // Non-enforcing "mine" filter: 'true' restricts to the caller's own runs
  // when an identity resolves. Default lists everything. Enum makes the boolean
  // contract explicit (the handler treats only 'true' as on).
  mine: z.enum(['true', 'false']).optional(),
  // Open-work inbox (#2747): 'true' lists terminal failed runs nothing has
  // adopted or superseded, excluding items whose end holds. Mutually exclusive with
  // status/conversationId.
  open: z.enum(['true', 'false']).optional(),
});

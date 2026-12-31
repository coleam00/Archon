/**
 * The wire shape of the attention stream (`watchAttentionQueue`): one line per open, close,
 * answer, lifecycle change or notice, each at the feed cursor it was produced at.
 */
import { z } from 'zod';
import { attentionQueueItemSchema } from './attention-queue';
import { projectRefSchema } from './project-ref';
import { attentionDegradedBaseSchema } from './schemas/attention-degraded';
import { nodeFailureKindSchema } from './schemas/node-execution';
import { recordSurfaceSchema } from './schemas/record-surface';
import { wayOutFields } from './schemas/run-move';
import { runStopRequestSchema } from './schemas/run-stop-request';
import {
  attentionAnswererProofSchema,
  attentionAnsweringRunSchema,
  storedAttentionAnswererSchema,
  terminalWorkflowRunStatusSchema,
  workflowRunStatusSchema,
} from './schemas/workflow-run';
import { workflowEventCursor } from './store';
import { workflowNoticeDataSchema } from './workflow-notice';

const cursorSchema = z.string().min(1).transform(workflowEventCursor);
/**
 * What a run is part of, from its row; both null when the stream could not read the row,
 * and on a line about an item no run holds.
 */
const runContextFields = { workflow: z.string().nullable(), parentRunId: z.string().nullable() };
const lineBase = {
  cursor: cursorSchema,
  project: projectRefSchema.nullable(),
  runId: z.string(),
  ...runContextFields,
};
/** A line about an item that closed: `ref` names it; `runId` is absent when no run held it. */
const itemLineBase = {
  cursor: cursorSchema,
  project: projectRefSchema.nullable(),
  ref: z.string(),
  runId: z.string().optional(),
  ...runContextFields,
};

/**
 * One line of the stream. `cursor` is the feed position the line was produced at;
 * `--after` it replays later readable feed events, excluding every line at that cursor.
 * `attention` carries the queue item exactly as the list builds it. Every line about a run
 * carries the run's `workflow` and `parentRunId` (null for a top-level run), so a consumer
 * can filter on them; a line about an item carries those of the run that holds it.
 */
export const attentionStreamLineSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('attention'),
    cursor: cursorSchema,
    /** True for the open items sent before `ready`. */
    snapshot: z.boolean(),
    project: projectRefSchema.nullable(),
    ...runContextFields,
    item: attentionQueueItemSchema,
  }),
  z.discriminatedUnion('reason', [
    z.object({
      type: z.literal('resolved'),
      ...itemLineBase,
      /** Null for an item with no occurrence: `usage_limit`, `stalled`, `unreadable`, or one no run holds. */
      occurrence: z.string().nullable(),
      reason: z.literal('answered'),
      answeredVia: recordSurfaceSchema.nullable(),
      /** Who answered an attention wait, when the answer recorded it (`attentionAnswererSchema`). */
      answeredBy: storedAttentionAnswererSchema.nullable(),
      /** How `answeredBy`'s name was established; null when the record does not say. */
      answeredByProof: attentionAnswererProofSchema.nullable(),
      /** Null outside a run and for a gate. Reported by the run's environment, not verified. */
      answeredFromRun: attentionAnsweringRunSchema.nullable(),
      /** Null when the row had already moved past the answer when the stream read it. */
      answeredAt: z.string().nullable(),
    }),
    z.object({
      type: z.literal('resolved'),
      ...itemLineBase,
      occurrence: z.string().nullable(),
      /** The item closed without an answer: resumed, ended, deleted, replaced, or no longer stalled. */
      reason: z.literal('withdrawn'),
    }),
    z.object({
      type: z.literal('resolved'),
      ...itemLineBase,
      occurrence: z.string().nullable(),
      /** An ask a later completed run of the same workflow on the same item replaced. */
      reason: z.literal('replaced'),
      replacedByRunId: z.string(),
    }),
    z.object({
      type: z.literal('resolved'),
      ...itemLineBase,
      occurrence: z.string().nullable(),
      /**
       * An item no run holds is no longer in the list. That is all the stream observed:
       * it does not know whether the item was answered or withdrawn.
       */
      reason: z.literal('no_longer_listed'),
    }),
  ]),
  z.object({
    type: z.literal('unmatched'),
    ...itemLineBase,
    occurrence: z.string(),
    revision: z.number().int().positive(),
  }),
  z.object({
    type: z.literal('terminal'),
    ...lineBase,
    status: terminalWorkflowRunStatusSchema,
    /**
     * The outcome the run completed with: `succeeded` or `failed` for a boolean outcome, or
     * the value of a named one. Null when the run did not complete or declares none.
     */
    outcome: z.string().min(1).nullable(),
    /**
     * Where a failed run failed: its terminal record's first failed node and the failure
     * kind that node's `node_failed` event recorded (null when it recorded none). Null
     * for any other status and when the record names no failed node or there is no record.
     */
    cause: z.object({ node: z.string(), errorClass: nodeFailureKindSchema.nullable() }).nullable(),
    /**
     * What a launch failure says (`launchFailureReason`: a preflight refusal's message, else a
     * fixed reason), or why a run completed with a failed outcome. No other failed run's error
     * text rides the stream: `cause` names where it failed.
     */
    reason: z.array(z.string()).min(1).optional(),
  }),
  z.object({ type: z.literal('resumed'), ...lineBase, status: z.literal('running') }),
  /** What a node of the run said the run did (`workflow notice`); `at` is when it said it. */
  z.object({
    type: z.literal('notice'),
    ...lineBase,
    at: z.string(),
    ...workflowNoticeDataSchema.shape,
  }),
  z.object({
    type: z.literal('owner_lost'),
    ...lineBase,
    observedStatus: workflowRunStatusSchema,
    /** The key of the item the run holds (`holdsItem`), so starts on it wait; null for none. */
    item: z.string().nullable().optional(),
    /** Absent when nobody asked the run to stop; when set, only abandon ends it as asked. */
    stopRequested: runStopRequestSchema.optional(),
    ...wayOutFields,
  }),
  z.object({ type: z.literal('ready'), cursor: cursorSchema }),
  /** Sent only after a read that reached the head, so a stream that cannot read stops sending them. */
  z.object({ type: z.literal('bookmark'), cursor: cursorSchema }),
  z.discriminatedUnion('reason', [
    attentionDegradedBaseSchema.extend({ cursor: cursorSchema }),
    /**
     * The watch completed no read for a while, whether reads fail or hang. Sent once; `reading`
     * follows when it has caught up. Nothing is lost in between.
     */
    z.object({
      type: z.literal('degraded'),
      reason: z.literal('not_reading'),
      /** Absent when the watch has not yet read where the feed starts. */
      cursor: cursorSchema.optional(),
    }),
  ]),
  /** After `not_reading`: the watch reads again, and everything up to `cursor` was sent. */
  z.object({ type: z.literal('reading'), cursor: cursorSchema }),
  /** The store cannot read the stream's cursor; the last line of the stream. */
  z.object({ type: z.literal('error'), error: z.literal('cursor_invalid') }),
]);
export type AttentionStreamLine = z.infer<typeof attentionStreamLineSchema>;

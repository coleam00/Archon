import { z } from 'zod';
import { WORKFLOW_NODE_TYPES } from '@archon/paths/telemetry-events';
import { effortLevelSchema, skipCauseSchema, workflowRunOutcomeSchema } from '../schemas';
import {
  attentionFormSchema,
  attentionLabelsSchema,
  attentionOptionSchema,
  attentionRecommendationSchema,
} from '../schemas/wait-node';
import { workflowNoticeDataSchema } from '../workflow-notice';
import { artifactPointerSchema } from '../schemas/artifact-pointer';
import { dryRunFireSchema } from './fires';

// The result is what a dry run shows, its secrets masked, so a text here can be longer than
// the wait or notice it came from allows, and an option id can hold `[REDACTED]`. The limits
// on both were checked where the wait was resolved and the notice emitted.
const shownNoticeSchema = workflowNoticeDataSchema.extend({
  text: z.string(),
  labels: z.record(z.string(), z.string()),
});

/**
 * Where a node's provider/model will come from at run time.
 *
 * The reason this is reported rather than required per node: after composition collapses a
 * workflow's config onto its own nodes (#1764), the honest answer to "what will this node
 * run on" is a chain, and making every node restate provider+model to make it visible
 * would be ~54 redundant lines in a 27-node workflow. Legibility instead of redundancy.
 */
const dryRunResolutionSchema = z.object({
  provider: z.string().optional(),
  model: z.string().optional(),
  effort: effortLevelSchema.optional(),
  /** Where each value came from — 'node', 'model ref', 'workflow', 'assistant config', … */
  providerFrom: z.string(),
  modelFrom: z.string(),
  effortFrom: z.string(),
  /** The workflow file this node was authored in, when it arrived through `include:`. */
  authoredIn: z.string().optional(),
  /**
   * Set when the node names one provider while its `model:` ref resolves to another. A
   * real run warns the user about this and uses the resolved provider; a dry run that
   * silently omitted it would report the outcome without the reason for it.
   */
  providerConflict: z
    .object({ declared: z.string(), resolved: z.string(), modelRef: z.string() })
    .optional(),
});
export type DryRunResolution = z.infer<typeof dryRunResolutionSchema>;

/** How a loop's last `until_bash` check ended, when it exited nonzero. */
const loopCheckSchema = z.object({
  exitCode: z.number().int(),
  /** What the check printed: masked and capped like a failed `bash:` node's reason. */
  diagnostic: z.string(),
});
export type LoopCheck = z.infer<typeof loopCheckSchema>;

const dryRunTraceBaseSchema = z.object({
  nodeId: z.string(),
  nodeType: z.enum(WORKFLOW_NODE_TYPES),
  resolvedText: z.string().optional(),
  output: z.string().optional(),
  iteration: z.number().int().positive().optional(),
  /** How often a step with a `retry:` ran; absent for a step nothing was executed for. */
  attempts: z.number().int().positive().optional(),
  /** Present when a loop ran out of rounds and `--exec-code` ran its `until_bash`. */
  lastCheck: loopCheckSchema.optional(),
  /** Present for nodes that take an AI turn; absent for bash/script/wait/cancel. */
  resolution: dryRunResolutionSchema.optional(),
  /**
   * For a `context: { resume }` node: the source it names, the node whose session it
   * continues (the source, a newer upstream resumer, or its own owner session), and the
   * parallel resumer branches it gave up.
   */
  session: z
    .object({
      source: z.string(),
      continues: z.string(),
      dropped: z.array(z.string()).optional(),
    })
    .optional(),
  /** The fully resolved operator ask; excluded from narrow fixture summaries. */
  attentionAsk: z
    .object({
      form: attentionFormSchema,
      options: z
        .array(attentionOptionSchema.omit({ value: true }).extend({ id: z.string() }))
        .optional(),
      recommendation: attentionRecommendationSchema.extend({ option: z.string() }).optional(),
      /** The files the question names. A dry run writes none, so it does not look for them. */
      artifacts: z.array(artifactPointerSchema).optional(),
      labels: attentionLabelsSchema.optional(),
      other: z.literal(true).optional(),
    })
    .optional(),
});

export const dryRunTraceEntrySchema = z.discriminatedUnion('state', [
  dryRunTraceBaseSchema.extend({
    state: z.literal('completed'),
    reason: z.string().optional(),
  }),
  dryRunTraceBaseSchema.extend({
    state: z.literal('stubbed'),
    reason: z.string().optional(),
  }),
  dryRunTraceBaseSchema.extend({
    state: z.literal('skipped'),
    reason: z.string(),
    cause: skipCauseSchema,
    diagnostic: z.string().optional(),
  }),
  dryRunTraceBaseSchema.extend({
    state: z.literal('failed'),
    reason: z.string(),
    kind: z.literal('operational').optional(),
  }),
  dryRunTraceBaseSchema.extend({
    state: z.literal('paused'),
    reason: z.string(),
  }),
]);
export type DryRunTraceEntry = z.infer<typeof dryRunTraceEntrySchema>;

export const dryRunResultSchema = z.object({
  workflow: z.string(),
  outcome: z.enum(['completed', 'failed', 'paused', 'cancelled']),
  /** Whether the workflow declares `returns.outcome`. */
  declaresOutcome: z.boolean(),
  /** `outcome` as the run row would hold it: the boolean form only. */
  authoredOutcome: workflowRunOutcomeSchema.nullable(),
  /**
   * `completed_outcome` as the run row would hold it: set only when the simulation
   * completed with a stubbed or executed returns value of the declared form.
   */
  completedOutcome: z.string().nullable(),
  trace: z.array(dryRunTraceEntrySchema),
  missingStubs: z.array(z.string()),
  /**
   * The subset of `missingStubs` a `trigger_rule: all_done` join tolerated (#2869) —
   * hydrated with a generated placeholder rather than failing the node. Always a
   * subset of `missingStubs`, never a replacement for it: a consumer that only cares
   * about genuinely blocking gaps filters `missingStubs` by this list; one that wants
   * every unverified node (the pre-#2869 contract) keeps reading `missingStubs` alone.
   */
  toleratedMissingStubs: z.array(z.string()),
  unusedStubs: z.array(z.string()),
  /** The notices executed code emitted, in order. None was sent. */
  notices: z.array(shownNoticeSchema),
  /** The trigger fires executed code asked for, in order. None was sent, so nothing started. */
  fires: z.array(dryRunFireSchema),
  summary: z.string().optional(),
});
export type DryRunResult = z.infer<typeof dryRunResultSchema>;

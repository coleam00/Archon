import { z } from 'zod';
import {
  chatApprovalDecisionSchema,
  chatAuthoredOutcomeSchema,
  chatCompletedOutcomeSchema,
} from './run-events';

const id = z.string().min(1);
/** An attention option: a decision plus what choosing it does, which a plugin may show. */
const chatAttentionOptionSchema = chatApprovalDecisionSchema.extend({
  does: z.string().optional(),
});
const pausedRun = {
  runId: id,
  workflowName: id,
  nodeId: id,
  pauseId: id.optional(),
  /**
   * How to answer the pause outside chat, one CLI command line each: its ref and every
   * choice it accepts. Display only; a host before this field sends none.
   */
  answerLines: z.array(z.string()).optional(),
};

/**
 * A run that needs attention, or the close of one a route was told about. `gate` is
 * answered with the `respond` run action and one of its decisions; `attention` with the
 * `answer` run action, or `resume` when it has no `pauseId` (a wait paused before answers
 * existed). `answerLines` says how to answer either from the CLI. `stalled` is a
 * run still running whose open tool calls report no progress. It takes no answer, gets no
 * follow-up, and is sent only to a plugin that declares `stallNotices`.
 */
export const chatAttentionNoticeSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('gate'),
    ...pausedRun,
    gateType: z.enum(['approval', 'interactive_loop', 'writeback']),
    message: z.string(),
    decisions: z.array(chatApprovalDecisionSchema),
  }),
  z.object({
    type: z.literal('attention'),
    ...pausedRun,
    message: z.string(),
    form: z.enum(['message', 'approval', 'select', 'multi_select']),
    options: z.array(chatAttentionOptionSchema),
    /** The option the workflow recommends and why; display only. */
    recommendation: z
      .object({
        option: id,
        why: z.string(),
        confidence: z.enum(['low', 'medium', 'high']).optional(),
      })
      .optional(),
  }),
  z.object({
    type: z.literal('terminal'),
    runId: id,
    workflowName: id,
    status: z.enum(['completed', 'failed', 'cancelled']),
    completedOutcome: chatCompletedOutcomeSchema.optional(),
    authoredOutcome: chatAuthoredOutcomeSchema.optional(),
    totalCostUsd: z.number().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('stalled'),
    runId: id,
    workflowName: id,
    nodeId: id,
    quietSince: z.iso.datetime(),
    /** Names of the open tools; never a call's title, command line or output. */
    tools: z.array(z.string()),
  }),
]);
export type ChatAttentionNotice = z.infer<typeof chatAttentionNoticeSchema>;

/**
 * `destination` is the configured route's opaque value, passed through unchanged.
 * `conversationId` is set only on a terminal notice: the id this plugin returned for
 * the run's earlier notice on the same route.
 */
export const chatAttentionNoticeRequestSchema = z.object({
  destination: id,
  conversationId: id.optional(),
  notice: chatAttentionNoticeSchema,
});
export type ChatAttentionNoticeRequest = z.infer<typeof chatAttentionNoticeRequestSchema>;

/** A plugin that can thread a follow-up returns the conversation the notice opened. */
export const chatAttentionNoticeResponseSchema = z.object({ conversationId: id.optional() });
export type ChatAttentionNoticeResponse = z.infer<typeof chatAttentionNoticeResponseSchema>;

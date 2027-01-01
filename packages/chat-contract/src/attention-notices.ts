import { isoTime } from '@archon/provider-contract/iso-time';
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
  pauseId: id,
  /** The ref the `answer` run action decides the pause by. */
  ref: id,
  /**
   * How to answer the pause from the CLI: the answer command by its ref, the command that
   * lists the full question and every choice, and each choice it accepts with its whole
   * command. `artifacts` holds one line of Markdown text for each file the question names: its
   * path and the command that prints it, or why there was nothing to read. Display only; a
   * host before either field sends none.
   */
  cliAnswer: z
    .object({
      command: id,
      see: id,
      choices: z.array(z.object({ label: z.string(), does: z.string().optional(), command: id })),
      artifacts: z.array(id).optional(),
    })
    .optional(),
};

/**
 * A run that needs attention, or the close of one a route was told about. `attention` is
 * answered with the `answer` run action by `ref`, with what its form accepts;
 * `cliAnswer` says how to answer it from the CLI. `stalled` is a
 * run still running whose open tool calls report no progress. It takes no answer, gets no
 * follow-up, and is sent only to a plugin that declares `stallNotices`.
 */
export const chatAttentionNoticeSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('attention'),
    ...pausedRun,
    message: z.string(),
    form: z.enum(['message', 'approval', 'select', 'multi_select']),
    options: z.array(chatAttentionOptionSchema),
    /**
     * The choice answered in the person's own words. It is not in `options`, because an
     * answer choosing it is refused without `text`: a control for it must collect text.
     * Absent when the wait does not offer it, and from a host before this field.
     */
    other: chatAttentionOptionSchema.optional(),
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
    quietSince: isoTime(),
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

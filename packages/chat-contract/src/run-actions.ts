import { z } from 'zod';

const id = z.string().min(1);
export const chatSenderSchema = z.object({
  platformUserId: id,
  displayName: z.string().optional(),
});
const target = { runId: id, sender: chatSenderSchema };
/**
 * `answer` decides a run's attention wait by the ref a notice carries, through the host's
 * one attention answer. `resume` continues a paused run; `cancel` cancels it.
 */
export const chatRunActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('answer'),
    ref: id,
    sender: chatSenderSchema,
    /** The option or decision ids to choose: one, except at a multi_select wait. */
    choose: z.array(id).optional(),
    /** Accept the pause's recommendation instead of choosing. */
    recommended: z.literal(true).optional(),
    text: z.string().optional(),
  }),
  z.object({ ...target, action: z.literal('resume') }),
  z.object({ ...target, action: z.literal('cancel') }),
]);
export type ChatRunAction = z.infer<typeof chatRunActionSchema>;

/**
 * Present, with `resumed: false`, when the action is recorded but the run's resource is
 * full: the run stays paused in its place and a continuation host continues it.
 */
const waitingForCapacity = z.literal(true).optional();
/**
 * Present, with `resumed: false`, when the continuation was refused and the run kept its
 * state. `message` says why, for the operator. `kind` names the refusal; the set is open, so
 * a plugin shows `message` and treats a kind it does not know like any other refusal.
 */
const refusal = z.object({ kind: z.string(), message: z.string() }).optional();
// A presentation projection: database rows and execution paths never cross this wire.
export const runActionResultSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('answered'),
    resumed: z.boolean(),
    waitingForCapacity,
    refusal,
  }),
  z.object({ kind: z.literal('resumed'), resumed: z.boolean(), waitingForCapacity, refusal }),
  z.object({ kind: z.literal('pending'), cleanupWarnings: z.array(z.string()).optional() }),
  /**
   * The run's executor was asked to stop it: it stops at its next status check and records
   * the run cancelled itself. Until then the run keeps its status, with its stop request.
   */
  z.object({
    kind: z.literal('stopping'),
    cleanupWarnings: z.array(z.string()).optional(),
    cascadeFailures: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal('stopped'),
    pid: z.number().int().positive(),
    cleanupWarnings: z.array(z.string()).optional(),
    cascadeFailures: z.number().int().nonnegative(),
    blockedParentRunId: id.nullable(),
  }),
]);
export type RunActionResult = z.infer<typeof runActionResultSchema>;

/**
 * What every surface says of the sub-runs a cancel cascade could not cancel
 * (`cascadeFailures`), without its own prefix. Undefined when there are none.
 */
export function cascadeFailureWarning(cascadeFailures: number): string | undefined {
  return cascadeFailures > 0
    ? `${String(cascadeFailures)} sub-run(s) could not be cancelled and may still be running; check \`archon workflow status\`.`
    : undefined;
}
export const chatRejectedSchema = z.object({
  status: z.literal('rejected'),
  reason: z.literal('not_allowed'),
});
export const chatRunActionResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('done'), result: runActionResultSchema }),
  chatRejectedSchema,
  z.object({ status: z.literal('forbidden'), message: z.string() }),
  z.object({
    status: z.literal('refused'),
    message: z.string(),
    abandonHint: z.string().optional(),
  }),
]);
export type ChatRunActionResponse = z.infer<typeof chatRunActionResponseSchema>;

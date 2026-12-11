import { z } from 'zod';
import { dagNodeBaseSchema } from './dag-node-base';
import { execNodeSchema } from './exec-node';
import { loopNodeConfigSchema } from './loop';
import { loopRetryConfigSchema } from './retry';

// The loop makes its own provider call. Its supported AI fields own both the
// authored projection and its ignored-field list (`LOOP_NODE_AI_FIELDS`).
export const loopAiAuthoringSchema = dagNodeBaseSchema.pick({
  model: true,
  provider: true,
  pi: true,
  allowed_tools: true,
  denied_tools: true,
  output_format: true,
});

/**
 * `agents:` a loop declared that its own provider call drops. The node never carries the
 * field — the loop runs without the role — but a loop calls its provider on every
 * iteration, so the run still refuses one whose provider cannot start a role its author
 * named. Only `agents:` is recorded: carrying the other fields a loop drops is a loader
 * decision the maintainer has not ruled on.
 *
 * A symbol does not ride `structuredClone`, so `cloneNodeWithEngineMetadata` re-attaches it.
 */
const DROPPED_LOOP_AGENTS = Symbol('archon.loop-dropped-agents');

interface NodeWithDroppedLoopAgents {
  [DROPPED_LOOP_AGENTS]?: true;
}

/** Record that this loop declared `agents:`. @see DROPPED_LOOP_AGENTS */
export function attachDroppedLoopAgents(node: object): void {
  (node as NodeWithDroppedLoopAgents)[DROPPED_LOOP_AGENTS] = true;
}

/** Whether this loop declared an `agents:` its own provider call drops. @see DROPPED_LOOP_AGENTS */
export function droppedLoopAgents(node: object): boolean {
  return (node as NodeWithDroppedLoopAgents)[DROPPED_LOOP_AGENTS] === true;
}

/**
 * Loop node schema — extends base with `loop` config.
 * The authored AI projection selects fields consumed by each iteration; remaining
 * AI fields warn as ignored. Retry policy applies to each failed iteration.
 */
export const loopNodeSchema = dagNodeBaseSchema.extend({
  kind: z.literal('loop'),
  retry: loopRetryConfigSchema.optional(),
  loop: loopNodeConfigSchema,
  timeout: execNodeSchema.shape.timeout,
});

/** DAG node that runs an AI prompt in a loop until a completion condition is met */
export type LoopNode = z.infer<typeof loopNodeSchema>;

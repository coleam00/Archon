import { z } from 'zod';
import { effortLevelSchema } from './effort';
import { tierNameSchema } from './model-binding';
import { nodeStateSchema } from './node-state';

/**
 * The binding a node's latest execution recorded when it started, so a run that kept an
 * older model configuration shows the one it runs on. Each field is absent when the node
 * recorded none: a command, a wait or a child-run step runs no model, and an agent step
 * whose provider picks its own default records no `model`. `model` is the requested
 * model, not the id a provider reports back on completion.
 */
export const runStepBindingSchema = z.object({
  provider: z.string().optional(),
  model: z.string().optional(),
  tier: tierNameSchema.optional(),
  effort: effortLevelSchema.optional(),
});
export type RunStepBinding = z.infer<typeof runStepBindingSchema>;

/**
 * One top-level node of a run, as a run list shows its progress, with its recorded
 * binding. `started_at` is when the node's first attempt started; `duration_ms` sums every
 * attempt's recorded duration and is present only on a node that has ended, so a node
 * suspended at a wait has none. `command` is present when the node's latest execution
 * recorded a `bash:` or `script:` node, and absent on any other step, including a pending
 * one, a `workflow:` step waiting on its child run, and a gate or wait.
 */
export const runStepSchema = z.object({
  node_id: z.string(),
  state: nodeStateSchema,
  started_at: z.string().datetime({ offset: true }).optional(),
  duration_ms: z.number().optional(),
  command: z.literal(true).optional(),
  ...runStepBindingSchema.shape,
});
export type RunStep = z.infer<typeof runStepSchema>;

/** The longest `text` a run list carries of a run's last agent message. */
export const RUN_PROGRESS_MESSAGE_LENGTH = 500;

export const runLastMessageSchema = z.object({
  node_id: z.string(),
  at: z.string(),
  text: z.string().max(RUN_PROGRESS_MESSAGE_LENGTH),
  truncated: z.literal(true).optional(),
});
export type RunLastMessage = z.infer<typeof runLastMessageSchema>;

/**
 * What an active run is doing, for a run list. `steps` holds one entry per node of the
 * run's recorded graph in authored order. `last_observed_at` is the later of the run's
 * heartbeat (`last_activity_at`) and its newest event.
 */
export const runProgressSchema = z.object({
  steps: z.array(runStepSchema),
  last_observed_at: z.string().nullable(),
  /**
   * True while the run has running nodes and none of them, at any depth, records anything
   * while it runs. Only an agent node and a `loop:` node record while they run; every other
   * kind records nothing until it ends: a `bash:` or `script:` node, a `workflow:` node
   * waiting on its child run, an `approval:` gate, a `wait:` node, a `cancel:` node, an
   * `include:` node with `fan_out:`, and a `loop_group:` container. A reader suppresses the
   * quiet warning for such a run because the engine cannot observe these steps, not because
   * the run is healthy: a hung command looks the same as a long one.
   */
  silent_by_design: z.boolean(),
  /**
   * The agent message chunk the run stored last. A provider that flushes a reply block
   * early stores it as several chunks, so this can be the tail of a block.
   */
  last_message: runLastMessageSchema.nullable(),
  /** The branch of the run's worktree or container environment; null for a run with none. */
  branch: z.string().nullable(),
  /** The base branch the run was dispatched with; null when it recorded none. */
  base_branch: z.string().nullable(),
});
export type RunProgress = z.infer<typeof runProgressSchema>;

/** `text` as a run list carries it: whole, or cut to the bound and marked. */
export function boundedMessageText(text: string): Pick<RunLastMessage, 'text' | 'truncated'> {
  return text.length > RUN_PROGRESS_MESSAGE_LENGTH
    ? { text: text.slice(0, RUN_PROGRESS_MESSAGE_LENGTH), truncated: true }
    : { text };
}

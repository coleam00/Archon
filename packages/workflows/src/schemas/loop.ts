/**
 * When a `loop:` repeats its nodes, when it stops, and what running out of rounds means.
 * `loopGroupNodeConfigSchema` (dag-node.ts) adds the `nodes:` it repeats.
 */
import { z } from 'zod';

const UNTIL_BASH_MISSING =
  "'loop.until_bash' is required: a shell check run after each round, where exit 0 ends the loop. " +
  "It can read a body node's structured output, e.g. " +
  '\'done=$step.output.done; [ "$done" = true ]\'';

export const loopControlSchema = z.object({
  /** Maximum iterations allowed; reaching it unmet fails the node unless `on_exhausted`. */
  max_iterations: z.number().int().positive("'loop.max_iterations' must be a positive integer"),
  /**
   * What reaching `max_iterations` without a passing `until_bash` does: `fail` (the
   * default) fails the node; `complete` completes it with the last iteration's output,
   * unchanged in shape. Only exhaustion completes: a failing iteration still fails.
   */
  on_exhausted: z.enum(['fail', 'complete']).optional(),
  /** Whether to start fresh session each iteration (default: false). */
  fresh_context: z.boolean().default(false),
  /**
   * The bash script run after each iteration; exit 0 = complete. A blank one is refused,
   * because `bash -c "   "` exits 0 and would complete on iteration 1. The script is not
   * trimmed: it runs verbatim, and leading whitespace can be meaningful inside one (a
   * heredoc body, an indented continuation).
   */
  until_bash: z
    .string({ error: issue => (issue.input === undefined ? UNTIL_BASH_MISSING : undefined) })
    .refine(value => value.trim().length > 0, "'loop.until_bash' must be a non-blank shell script"),
});

export type LoopControl = z.infer<typeof loopControlSchema>;

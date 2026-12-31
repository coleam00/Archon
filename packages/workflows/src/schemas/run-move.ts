/**
 * The way out of an attention item as the engine answers it: why it needs someone, in words, and
 * the moves open on it now. Every surface shows this answer, so none decides a move itself.
 */
import { z } from 'zod';

export const runMoveSchema = z
  .object({
    action: z.enum(['resume', 'abandon', 'execute']),
    via: z.enum(['server', 'terminal']),
    /** The CLI command that makes the move. */
    command: z.string(),
  })
  .meta({
    id: 'RunMove',
    description:
      'One move open on a run now. `via` is `server` when an operation of the server can make it, and `terminal` when it has to be made on a machine with `command`: the one that has the container of a run, or the host of an admitted start. `command` is the CLI command either way.',
  });
export type RunMove = z.infer<typeof runMoveSchema>;

/** This build always sets both; they are optional for a reader of what an older one wrote. */
export const wayOutFields = {
  /**
   * Why it needs someone, in words and without commands, as on a `stopped` item. Show it; to
   * decide, read the typed fields, never this text.
   */
  cause: z.string().optional(),
  /** What can be done now, in the order to offer it. */
  moves: z.array(runMoveSchema).optional(),
};

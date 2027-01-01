/**
 * `attention` of a trigger file: the binding starts when something new on its project needs
 * someone, at most once per gap. The process that watches events decides when
 * (`attention-rules` in core).
 */
import { z } from 'zod';

export const attentionTriggerSchema = z
  .object({
    /**
     * The shortest time between two starts of the rule, counted from start to start. It bounds
     * what the rule costs and how late it is, so every rule names its own.
     */
    minIntervalSeconds: z
      .number({
        error:
          'must be the shortest time between two starts in whole seconds, such as 3600; every attention rule names its own',
      })
      .int()
      .positive(),
    /** The declared input that receives what changed: a list of `attentionChangeSchema`. */
    input: z.string().min(1).optional(),
  })
  .strict();
export type AttentionTrigger = z.infer<typeof attentionTriggerSchema>;

/**
 * One attention entry as a start is told of it. It names the entry and holds none of its text:
 * the workflow reads that itself, by `ref`.
 */
export const attentionChangeSchema = z.object({
  kind: z.string(),
  ref: z.string(),
  /** The project's key. */
  project: z.string(),
  /** The item's key; null when the entry is about no item. */
  item: z.string().nullable(),
});
export type AttentionChange = z.infer<typeof attentionChangeSchema>;

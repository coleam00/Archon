/**
 * An item's change: the forge's identity of the change proposed for the item, such as a
 * pull request URL. A run's end reads the forge through it for a merge made any other way
 * than `pr.merge` (`observeItemMerge`), and the reads of runs and items show it as the item's
 * pull request (`item-pull-request.ts`). Recording again replaces it, so a new pull request on
 * the item takes the old one's place.
 */
import { z } from 'zod';
import { itemMergeChangeSchema } from './item-merge';
import { attentionAnsweringRunSchema } from './run-wait';

/** The forge's number for the change. The stores hold it in 32 bits. */
export const itemChangeNumberSchema = z.int32().positive();

export const itemChangeSchema = z.object({
  change: itemMergeChangeSchema,
  /** Null when whoever recorded the change gave none. */
  number: itemChangeNumberSchema.nullable(),
  /** When the change was last recorded; recording again replaces it. */
  recordedAt: z.string().datetime(),
  /** The run and node the call came from, reported by its environment and not verified. */
  fromRun: attentionAnsweringRunSchema.nullable(),
});
export type ItemChange = z.infer<typeof itemChangeSchema>;

/** A change row the store could not read. A run's end then observes no merge through it. */
export const itemChangeDegradedSchema = z.object({
  type: z.literal('degraded'),
  reason: z.literal('change_unreadable'),
  itemId: z.string(),
});
export type ItemChangeDegraded = z.infer<typeof itemChangeDegradedSchema>;

export interface ItemChangeReport {
  projectKey: string;
  key: string;
  change: string;
  number: number | null;
  fromRun: z.infer<typeof attentionAnsweringRunSchema> | null;
}

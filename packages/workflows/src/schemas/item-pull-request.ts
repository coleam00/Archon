/**
 * An item's pull request as every read of a run or an item shows it. The store derives it from
 * the item's recorded change and merge (`listItemPullRequests`); this module owns its shape.
 */
import { z } from 'zod';
import { itemChangeSchema } from './item-change';

const pullRequestSchema = z.object({
  /** The recorded change as stored, never parsed. */
  url: itemChangeSchema.shape.change,
  number: itemChangeSchema.shape.number,
  merged: z.boolean(),
});
export type ItemPullRequest = z.infer<typeof pullRequestSchema>;

export const itemPullRequestSchema = pullRequestSchema
  .nullable()
  .describe(
    "The item's current pull request, as Archon recorded it; a later run on the item may have opened it. " +
      '`number` is null when none was recorded with it. `merged: false` means that no merge of it is recorded: ' +
      'the forge was not asked. Null when no pull request is recorded for the item.'
  );

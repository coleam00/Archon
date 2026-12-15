/**
 * The operator operations that record a forge fact on an item: the change proposed for it and
 * its merge. Joined into the one table in `../operator-declarations`.
 */
import { declareOperations } from '../operation-names';
import { ITEM_SCOPE, ITEM_TARGET } from './item-target';

const CHANGE = {
  kind: 'string',
  required: true,
  value: '<ref>',
  description: "The item's change, such as its pull request URL",
} as const;

export const itemRecordDeclarations = declareOperations({
  itemChangeRecord: {
    resource: 'item',
    action: 'changeRecord',
    // No starter owns an item, so only the operator or an admin records its forge facts.
    permission: 'admin',
    cli: {
      input: { ...ITEM_TARGET, change: CHANGE },
      noProjectScope: ITEM_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'Record the change proposed for an item, such as its pull request URL, writing the item on first use; recording again replaces it',
      failure: "Failed to record the item's change",
    },
  },
  itemMergeRecord: {
    resource: 'item',
    action: 'mergeRecord',
    permission: 'admin',
    cli: {
      input: {
        ...ITEM_TARGET,
        change: CHANGE,
        at: {
          kind: 'string',
          required: true,
          value: '<ISO time>',
          description: 'When the forge says the change merged, with an offset',
        },
        commit: {
          kind: 'string',
          value: '<sha>',
          description: 'The full merge commit, when the forge gave one',
        },
      },
      noProjectScope: ITEM_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        "Record that an item's change merged, as the forge reported it; recorded once, a second report keeps the first",
      failure: "Failed to record the item's merge",
    },
  },
});

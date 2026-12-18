/**
 * How an operator operation names one item, shared by every item family: the flags of
 * `itemTargetSchema` (`../run-target`), which an item operation spreads into its input. The
 * table's join checks them against that schema.
 */

/** Why `--chat-project-id` does not apply to an operation on an item target. */
export const ITEM_SCOPE = 'an item target: it names its project itself with --project.';

/** The flags of an item target: its project and its key. */
export const ITEM_TARGET = {
  project: {
    kind: 'string',
    required: true,
    value: '<id|name|key>',
    description: 'The project the item is in, by project id, project name or project key',
  },
  item: { kind: 'string', required: true, value: '<key>', description: "The item's key" },
} as const;

/**
 * How an operator operation names one item, shared by every item family: the flags of
 * `itemTargetSchema` (`../run-target`), which describes both inputs and which an item operation
 * spreads into its input. The table's join checks the flags against that schema.
 */

/** Why `--chat-project-id` does not apply to an operation on an item target. */
export const ITEM_SCOPE = 'an item target: it names its project itself with --project.';

/** The flags of an item target: its project and its key. */
export const ITEM_TARGET = {
  project: {
    kind: 'string',
    required: true,
    value: '<id|name|key>',
  },
  item: { kind: 'string', required: true, value: '<key>' },
} as const;

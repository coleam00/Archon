/** The `landing` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';
import { ITEM_SCOPE, ITEM_TARGET } from './item-target';

export const landingDeclarations = declareOperations({
  landingRecord: {
    resource: 'landing',
    action: 'record',
    // A landing has no starter: it reaches every later run on the item.
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      input: {
        ...ITEM_TARGET,
        branch: {
          kind: 'string',
          required: true,
          value: '<name>',
          description: "The branch the item's change lands on",
        },
        from: {
          kind: 'string',
          value: '<start-point>',
          description:
            "Create the branch on the project's remote from this commit or branch (<remote>/main for the remote's tip) before recording it; a branch the remote has is left where it is",
        },
      },
      noProjectScope: ITEM_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        "Record the branch an item's change lands on, first creating it on the project's remote from a start point when one is given",
      failure: 'Failed to record the landing branch',
    },
  },
});

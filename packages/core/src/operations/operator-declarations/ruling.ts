/** The `ruling` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';
import { ITEM_SCOPE, ITEM_TARGET } from './item-target';

/** Why `--chat-project-id` does not apply to an operation on a ruling. */
const RULING_SCOPE = 'a ruling: its id names one ruling across the install.';

export const rulingDeclarations = declareOperations({
  rulingRecord: {
    resource: 'ruling',
    action: 'record',
    // A ruling has no starter: it reaches every later run on the item.
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      takesAs: true,
      input: {
        ...ITEM_TARGET,
        text: {
          kind: 'string',
          required: true,
          value: '<text>',
          description: "The decision, as the stages that read the item's answers will see it",
        },
      },
      noProjectScope: ITEM_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'Record a ruling on an item, a decision made without a question being asked, and name the waiting starts it will not reach',
      failure: 'Failed to record the ruling',
    },
  },
  rulingWithdraw: {
    resource: 'ruling',
    action: 'withdraw',
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      takesAs: true,
      input: {
        ruling: {
          kind: 'string',
          required: true,
          value: '<id>',
          description: 'The ruling to withdraw, by its id',
        },
      },
      noProjectScope: RULING_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'Withdraw a ruling, keeping its record, and name the waiting starts the withdrawal will not reach',
      failure: 'Failed to withdraw the ruling',
    },
  },
});

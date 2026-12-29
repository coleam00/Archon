/** The `link` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';
import { ITEM_SCOPE, ITEM_TARGET } from './item-target';

/** Why `--chat-project-id` does not apply to withdrawing a link. */
const LINK_SCOPE = 'a link: its id names one link across the install; --project scopes it.';

export const linkDeclarations = declareOperations({
  linkRecord: {
    resource: 'link',
    action: 'record',
    // A link has no starter, and it reaches other items: an active `part_of` gives the
    // from-item its landing branch, and a `linked` trigger starts stages across links.
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      takesAs: true,
      input: {
        ...ITEM_TARGET,
        kind: {
          kind: 'string',
          required: true,
          value: '<depends_on|part_of|duplicate_of>',
          description:
            'What the item is to the other: waits for it, is a piece of it, or a duplicate of it',
        },
        to: {
          kind: 'string',
          required: true,
          value: '<key>',
          description: 'The item the link points at, in the same project',
        },
      },
      noProjectScope: ITEM_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Record a directed link from one item of a project to another',
      failure: 'Failed to record the link',
    },
  },
  linkWithdraw: {
    resource: 'link',
    action: 'withdraw',
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      takesAs: true,
      input: {
        link: {
          kind: 'string',
          required: true,
          value: '<id>',
          description: 'The link to withdraw, by its id',
        },
        project: {
          kind: 'string',
          value: '<id|name|key>',
          description: 'Refuse unless the link is from an item of this project',
        },
      },
      noProjectScope: LINK_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Withdraw a link between items, keeping its record',
      failure: 'Failed to withdraw the link',
    },
  },
});

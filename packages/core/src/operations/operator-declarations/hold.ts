/** The `hold` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

/** Why `--chat-project-id` does not apply to a hold operation. */
const HOLD_SCOPE = 'a hold: its scope is its --project and --item.';

/** The flags that name a hold's scope; with neither, a set or withdraw names the install. */
const HOLD_TARGET = {
  project: {
    kind: 'string',
    value: '<id|name|key>',
    description: 'The registered project, by codebase id, name or project key',
  },
  item: {
    kind: 'string',
    value: '<key>',
    description: 'With --project: the item in it, and the items part_of it',
  },
} as const;
const HOLD_REASON = {
  reason: { kind: 'string', value: '<text>', description: 'Why, shown wherever the hold is read' },
} as const;

export const holdDeclarations = declareOperations({
  holdSet: {
    resource: 'hold',
    action: 'set',
    // A hold has no starter: it keeps every run in its scope.
    permission: 'admin',
    readOnly: false,
    cli: {
      takesAs: true,
      input: { ...HOLD_TARGET, ...HOLD_REASON },
      noProjectScope: HOLD_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Hold new runs on the install, a project or an item',
      failure: 'Failed to set the hold',
    },
  },
  holdAllow: {
    resource: 'hold',
    action: 'allow',
    permission: 'admin',
    readOnly: false,
    cli: {
      takesAs: true,
      // An allow names the project it lets through; a set or withdraw with none names the install.
      input: {
        ...HOLD_TARGET,
        project: { ...HOLD_TARGET.project, required: true },
        ...HOLD_REASON,
      },
      noProjectScope: HOLD_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Allow a project or an item through every broader hold that keeps it',
      failure: 'Failed to allow through the hold',
    },
  },
  holdWithdraw: {
    resource: 'hold',
    action: 'withdraw',
    permission: 'admin',
    readOnly: false,
    cli: {
      input: {
        ...HOLD_TARGET,
        setId: {
          kind: 'string',
          value: '<id>',
          description:
            'Withdraw only the hold, and only while its setId, as `hold list` shows it, is this one',
        },
      },
      noProjectScope: HOLD_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Withdraw the hold, or the allows, set on the install, a project or an item',
      failure: 'Failed to withdraw the hold',
    },
  },
  holdList: {
    resource: 'hold',
    action: 'list',
    permission: 'anyone',
    readOnly: true,
    cli: {
      input: {},
      noProjectScope: HOLD_SCOPE,
    },
    http: {
      method: 'get',
      summary: 'Every hold on the install, a project or an item, and every allow through one',
      failure: 'Failed to read the holds',
    },
  },
});

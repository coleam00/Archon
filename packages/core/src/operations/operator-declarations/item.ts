/** The `item` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';
import { ITEM_SCOPE, ITEM_TARGET } from './item-target';
import { RUN_TARGET_SCOPE } from './scopes';

/** The `--change` flag the change and merge records share. */
const CHANGE = {
  kind: 'string',
  required: true,
  value: '<ref>',
} as const;

export const itemDeclarations = declareOperations({
  itemOrder: {
    resource: 'item',
    action: 'order',
    // The start runs as its binding's user, whoever orders, so only the operator or an admin may.
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      input: {
        url: {
          kind: 'string',
          required: true,
          value: '<url>',
        },
        priority: { kind: 'boolean' },
        inputs: {
          kind: 'pairs',
          flag: 'input',
          value: '<name=value>',
        },
      },
      noProjectScope: 'an order: its URL names the project.',
    },
    http: {
      method: 'post',
      summary:
        "Order an issue or pull request by its URL: fires its project's registered order binding, as a fire of that file by hand would, unless the item is already in work",
      failure: 'Failed to order the item',
    },
  },
  itemList: {
    resource: 'item',
    action: 'list',
    permission: 'anyone',
    readOnly: true,
    cli: {
      input: {
        project: {
          kind: 'string',
          required: true,
          value: '<id|name|key>',
        },
        state: {
          kind: 'strings',
          value: '<state>',
        },
      },
      noProjectScope: "a list of a project's items: it names its project with --project.",
    },
    http: {
      // POST: a query value is one string, and `state` is a list.
      method: 'post',
      summary:
        "List a project's items, run or not, by where they stand now, most recently active first; without state, every item not done or resting",
      failure: 'Failed to list the items',
    },
  },
  itemConfigSet: {
    resource: 'item',
    action: 'configSet',
    // The config decides which providers and accounts the items' runs spend.
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      takesAs: true,
      command: ['workflow', 'config'],
      input: {
        project: {
          kind: 'string',
          required: true,
          value: '<project>',
        },
        item: {
          kind: 'string',
          value: '<key>',
        },
        config: {
          kind: 'string',
          required: true,
          value: '<absolute path>',
        },
      },
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'Set the run config one item, or every open item of a project, runs on from its next start',
      failure: 'Failed to set the item config',
    },
  },
  itemEnd: {
    resource: 'item',
    action: 'end',
    // An end has no starter, and it changes how every reader sees an item other users' runs
    // are on.
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      takesAs: true,
      input: {
        ...ITEM_TARGET,
        reason: {
          kind: 'string',
          required: true,
          value: '<text>',
        },
      },
      noProjectScope: ITEM_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'End an item: nothing more will happen on it, so it rests and the refused starts already on it leave attention, until a new step, start or resume opens it; a run that failed with an unknown outcome stays listed and keeps it failed until it is resumed or abandoned',
      failure: 'Failed to end the item',
    },
  },
  itemTitleSet: {
    resource: 'item',
    action: 'titleSet',
    // An item has no starter, so only the operator or an admin writes it, though a title is
    // only what readers see.
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      input: {
        ...ITEM_TARGET,
        title: {
          kind: 'string',
          required: true,
          value: '<title>',
        },
      },
      noProjectScope: ITEM_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Set what an item is called, writing the item on first use',
      failure: 'Failed to set the item title',
    },
  },
  itemPrioritySet: {
    resource: 'item',
    action: 'prioritySet',
    // An item has no starter, and its priority reorders every user's queued starts.
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: { input: ITEM_TARGET, noProjectScope: ITEM_SCOPE },
    http: {
      method: 'post',
      summary:
        'Give an item priority, writing the item on first use: its queued starts, and those of items part_of it, go first',
      failure: 'Failed to set the item priority',
    },
  },
  itemPriorityWithdraw: {
    resource: 'item',
    action: 'priorityWithdraw',
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: { input: ITEM_TARGET, noProjectScope: ITEM_SCOPE },
    http: {
      method: 'post',
      summary:
        "Withdraw an item's own priority, and read what it still has through the items it is part_of",
      failure: 'Failed to withdraw the item priority',
    },
  },
  itemChangeRecord: {
    resource: 'item',
    action: 'changeRecord',
    // No starter owns an item, so only the operator or an admin records its forge facts.
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      input: {
        ...ITEM_TARGET,
        change: CHANGE,
        number: {
          kind: 'integer',
          value: '<n>',
        },
      },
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
    readOnly: false,
    deletes: null,
    cli: {
      input: {
        ...ITEM_TARGET,
        change: CHANGE,
        at: {
          kind: 'string',
          required: true,
          value: '<ISO time>',
        },
        commit: {
          kind: 'string',
          value: '<sha>',
        },
        branch: {
          kind: 'string',
          value: '<name>',
        },
      },
      noProjectScope: ITEM_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        "Record that an item's change merged, as the forge reported it; recorded once, a second report keeps the first, and the item's pull request reads as merged when the report names it",
      failure: "Failed to record the item's merge",
    },
  },
});

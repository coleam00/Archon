/** The `item` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';
import type { ITEM_GET_CLI_COMMAND, ITEM_GET_OPERATION } from '@archon/workflows/item-get-command';
import { ITEM_SCOPE, ITEM_TARGET } from './item-target';
import { RUN_TARGET_SCOPE } from './scopes';

/** The `--change` flag the change and merge records share. */
const CHANGE = {
  kind: 'string',
  required: true,
  value: '<ref>',
  description: "The item's change, such as its pull request URL",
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
          description: "The issue's or pull request's web URL; it names the project and the item",
        },
        priority: { kind: 'boolean', description: 'Give the item priority with the order' },
        inputs: {
          kind: 'pairs',
          flag: 'input',
          value: '<name=value>',
          description: 'A further input the order binding accepts; repeatable',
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
  itemGet: {
    resource: 'item',
    action: 'get',
    permission: 'anyone',
    readOnly: true,
    cli: {
      input: {
        project: {
          kind: 'string',
          value: '<id|name|key>',
          description: 'With --item: the project the item is in, by id, name or key',
        },
        item: { kind: 'string', value: '<key>', description: "With --project: the item's key" },
        run: {
          kind: 'string',
          value: '<run-id>',
          description:
            'In place of --project and --item: the item this run is on, by the full id of the run',
        },
      },
      noProjectScope: 'a read of one item: it names its project, or a run on the item, itself.',
    },
    http: {
      // POST: the input is one of two forms, which a query does not carry.
      method: 'post',
      summary:
        'Read one item whole, by its project and key or by a run on it: its runs, open questions, answers with the option chosen, rulings and links with their ids, and its pull request',
      failure: 'Failed to read the item',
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
          description: 'The project, by project id, project name or project key',
        },
        state: {
          kind: 'strings',
          value: '<state>',
          description:
            'Keep the items standing in this state; repeatable. Without it, every state but done and resting',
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
          description: 'The project the items are in, by id, name or key',
        },
        item: {
          kind: 'string',
          value: '<key>',
          description: 'The item to set; without it, every open item of the project',
        },
        config: {
          kind: 'string',
          required: true,
          value: '<absolute path>',
          description: 'The run config file the items run on from their next start',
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
          description: 'Why nothing more will happen on the item',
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
          description: 'What the item is called; setting it again replaces it',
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
    cli: {
      input: {
        ...ITEM_TARGET,
        before: {
          kind: 'string',
          value: '<key>',
          description:
            'Put the item in front of this one, which has priority; without it, a new one goes to the end of the list',
        },
        beforeProject: {
          kind: 'string',
          value: '<id|name|key>',
          description: "With --before: the project that item is in, when it is not the item's own",
        },
      },
      noProjectScope: ITEM_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'Give an item priority, writing the item on first use: its queued starts, and those of items part_of it, go ahead of those without, in the order of the one list itemPriorityList reads. Without before, an item new to the list goes to its end and one on it stays where it is; with before, the item goes in front of that one',
      failure: 'Failed to set the item priority',
    },
  },
  itemPriorityList: {
    resource: 'item',
    action: 'priorityList',
    permission: 'anyone',
    readOnly: true,
    cli: {
      input: {},
      noProjectScope: 'the one priority list of the install: it spans every project.',
    },
    http: {
      method: 'get',
      summary:
        'List the items of every project that have their own priority, in the order their starts go, each with its project and where it stands; starts that share the place of a work order go oldest first, and finished items are left out',
      failure: 'Failed to read the priority list',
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
          description:
            "The forge's number for the change, shown with it by the reads of runs and items; without it they show none",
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
          description: 'When the forge says the change merged, with an offset',
        },
        commit: {
          kind: 'string',
          value: '<sha>',
          description: 'The full merge commit, when the forge gave one',
        },
        branch: {
          kind: 'string',
          value: '<name>',
          description:
            "The branch the change landed on; recorded as the item's landing when it has none",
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

// Attention and refusals name the item read and spell its CLI command from
// `@archon/workflows/item-get-command`: a rename here fails the build rather than leaving them
// naming what is gone. Type-only, so the declarations stay plain data.
type ItemGetDeclared =
  typeof itemDeclarations.itemGet.cli.command extends typeof ITEM_GET_CLI_COMMAND
    ? typeof ITEM_GET_OPERATION extends keyof typeof itemDeclarations
      ? true
      : never
    : never;
const itemGetDeclared: ItemGetDeclared = true;
void itemGetDeclared;

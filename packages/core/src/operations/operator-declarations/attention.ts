/** The `attention` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';
import { CWD_PROJECT_ON_CLI, REF_SCOPE } from './scopes';

export const attentionDeclarations = declareOperations({
  attentionGet: {
    resource: 'attention',
    action: 'get',
    permission: 'anyone',
    readOnly: true,
    cli: {
      command: ['workflow', 'attention'],
      input: {
        ref: {
          kind: 'string',
          required: true,
          value: '<ref>',
        },
      },
      selectedBy: 'ref',
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'get',
      summary: 'Read the open attention item a ref names',
      failure: 'Failed to get the attention item',
    },
  },
  attentionFeed: {
    resource: 'attention',
    action: 'feed',
    permission: 'anyone',
    readOnly: true,
    cli: {
      command: ['workflow', 'attention'],
      modeFlag: {
        flag: 'wait',
        description:
          'Wait until the attention items differ from --after, print what changed and every\nopen ref with the next cursor, and exit; --timeout bounds the wait',
      },
      // Help shows these rows for the list and `--watch` modes too, which read the same flags.
      input: {
        after: {
          kind: 'string',
          value: '<cursor>',
          onCli:
            'On the CLI it goes with --wait, or with --watch --protocol, which replays the readable events after it; gaps may remain',
        },
        timeout: {
          kind: 'integer',
          value: '<seconds>',
        },
        project: {
          kind: 'string',
          value: '<id|name|key>',
          onCli: CWD_PROJECT_ON_CLI,
        },
        all: { kind: 'boolean' },
        label: {
          kind: 'pairs',
          value: '<k=v>',
        },
      },
      noProjectScope:
        "this command: its scope is --project, --all, or the working directory's project.",
    },
    // A read despite the POST: a cursor over many items outgrows a query string.
    http: {
      method: 'post',
      summary:
        'Wait until the attention items differ from a cursor or the timeout passes: on a change, return what changed, every open ref and the next cursor; on a timeout, only the next cursor',
      failure: 'Failed to read the attention feed',
    },
  },
  attentionAnswer: {
    resource: 'attention',
    action: 'answer',
    permission: 'runStarter',
    readOnly: false,
    deletes:
      "When the answer is discard on a container run's write-back: every change the run made in its container.",
    cli: {
      takesAs: true,
      command: ['workflow', 'answer'],
      input: {
        ref: {
          kind: 'string',
          required: true,
          value: '<ref>',
        },
        choose: {
          kind: 'strings',
          value: '<id>',
        },
        recommended: {
          kind: 'boolean',
        },
        text: {
          kind: 'string',
          value: '<text>',
        },
      },
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Answer an attention queue item by its ref',
      failure: 'Failed to answer the attention item',
    },
  },
  attentionWithdraw: {
    resource: 'attention',
    action: 'withdraw',
    permission: 'runStarter',
    readOnly: false,
    deletes: null,
    cli: {
      takesAs: true,
      command: ['workflow', 'withdraw'],
      input: {
        ref: {
          kind: 'string',
          required: true,
          value: '<ref>',
        },
      },
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Withdraw an ask, or the open waits, a completed run left, by its ref',
      failure: 'Failed to withdraw the attention item',
    },
  },
  attentionClaim: {
    resource: 'attention',
    action: 'claim',
    permission: 'runStarter',
    readOnly: false,
    deletes: null,
    cli: {
      takesAs: true,
      command: ['workflow', 'claim'],
      input: {
        ref: {
          kind: 'string',
          required: true,
          value: '<ref>',
        },
        minutes: {
          kind: 'integer',
          value: '<minutes>',
        },
      },
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Claim an attention item by its ref, or renew the claim the caller holds',
      failure: 'Failed to claim the attention item',
    },
  },
  attentionRelease: {
    resource: 'attention',
    action: 'release',
    permission: 'runStarter',
    readOnly: false,
    deletes: null,
    cli: {
      takesAs: true,
      command: ['workflow', 'release'],
      input: {
        ref: {
          kind: 'string',
          required: true,
          value: '<ref>',
        },
      },
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Release the claim the caller holds on an attention item',
      failure: 'Failed to release the attention item',
    },
  },
  attentionLabel: {
    resource: 'attention',
    action: 'label',
    permission: 'runStarter',
    readOnly: false,
    deletes: null,
    cli: {
      command: ['workflow', 'label'],
      input: {
        ref: {
          kind: 'string',
          required: true,
          value: '<ref>',
        },
        set: { kind: 'pairs', value: '<k=v>' },
        unset: { kind: 'strings', value: '<k>' },
      },
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Set or remove labels on the attention wait a ref names',
      failure: 'Failed to label the attention item',
    },
  },
});

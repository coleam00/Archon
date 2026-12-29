/** The `attention` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';
import { START_RESETS_CLONE } from './deletes';
import { REF_SCOPE } from './scopes';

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
          description:
            'In place of listing: read the open item the queue lists under that ref, with no list\nflag; refused once it closed or moved',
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
      // Help shows one row per flag for the whole command, so `--after`, `--project`, `--all`
      // and `--label` describe the list and `--watch` modes too.
      input: {
        after: {
          kind: 'string',
          value: '<cursor>',
          description:
            'With --wait: the cursor the last batch printed; without it the current set, at once\nWith --watch --protocol: replay readable events after a cursor; gaps may remain',
        },
        timeout: {
          kind: 'integer',
          value: '<seconds>',
          description: 'With --wait --after: how long to wait, at most 240 (the default)',
        },
        project: {
          kind: 'string',
          value: '<id|name|key>',
          description: 'Scope to another project',
        },
        all: { kind: 'boolean', description: 'The whole install' },
        label: {
          kind: 'pairs',
          value: '<k=v>',
          description: 'Exact label match; repeat to require several',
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
    deletes: `When the answer is discard on a container run's write-back: every change the run made in its container.\n${START_RESETS_CLONE}`,
    cli: {
      takesAs: true,
      command: ['workflow', 'answer'],
      input: {
        ref: {
          kind: 'string',
          required: true,
          value: '<ref>',
          description: 'The attention item to answer, by the ref the attention queue lists',
        },
        choose: {
          kind: 'strings',
          value: '<id>',
          description:
            'A choice the item accepts: a declared option; repeat for a multi_select (omit for a message form)',
        },
        recommended: {
          kind: 'boolean',
          description: 'In place of --choose: the option the item recommends',
        },
        text: {
          kind: 'string',
          value: '<text>',
          description: 'Free text recorded with the answer',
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
    deletes: START_RESETS_CLONE,
    cli: {
      takesAs: true,
      command: ['workflow', 'withdraw'],
      input: {
        ref: {
          kind: 'string',
          required: true,
          value: '<ref>',
          description: 'The ask, or wait:<run-id> for the open waits of a completed run',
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
          description:
            'The attention item to claim, by the ref the attention queue lists; claiming again as\nthe holder renews the lease from now',
        },
        minutes: {
          kind: 'integer',
          value: '<minutes>',
          description: 'How long the claim holds, 1 to 120 (default 15)',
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
          description:
            'The attention item whose claim to let go, by the ref the attention queue lists',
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
          description: 'The attention wait to label, by the ref the attention queue lists',
        },
        set: { kind: 'pairs', value: '<k=v>', description: 'Set a label; repeatable' },
        unset: { kind: 'strings', value: '<k>', description: 'Remove a label; repeatable' },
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

/** The `hold` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

/** Why `--chat-project-id` does not apply to a hold operation. */
const HOLD_SCOPE = 'a hold: its scope is its --project and --item, --install, or --run.';

/** The flags that name a hold's scope. */
const HOLD_TARGET = {
  project: {
    kind: 'string',
    value: '<id|name|key>',
    description: 'The registered project, by project id, project name or project key',
  },
  item: {
    kind: 'string',
    value: '<key>',
    description: 'With --project: the item in it, and the items part_of it',
  },
} as const;
/**
 * A set's or withdrawal's other scope. The whole install is named, never left as the default of
 * a missing project: one forgotten flag would stop every new run.
 */
const HOLD_INSTALL = {
  install: {
    kind: 'boolean',
    description: 'The whole install, every new run on it, instead of a --project',
  },
} as const;
/** What an allow or withdrawal does once it lets starts through, as its summary says it. */
const DRAINS =
  'then drain the queued starts it lets through on the hosts it can, which can start runs (drainedHosts)';
/** What a condition waits for, on a set of an item. */
const HOLD_UNTIL = {
  untilItem: {
    kind: 'string',
    value: '<key>',
    description:
      'With --project and --item: hold the item only until this item of the same project has landed, then start what it kept. Archon must already know the item: something is recorded on it, such as a title',
  },
  untilPullRequest: {
    kind: 'string',
    value: '<url>',
    description:
      'With --project and --item: hold the item only until the pull request at this URL has merged, whoever merges it, then start what it kept. It need not belong to an item or to the project',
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
    deletes: null,
    cli: {
      takesAs: true,
      input: { ...HOLD_TARGET, ...HOLD_INSTALL, ...HOLD_UNTIL, ...HOLD_REASON },
      noProjectScope: HOLD_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'Hold new runs on a project, an item in it, or with install the whole install: every new run on it waits. With untilItem the hold on the item ends by itself once that item has landed, and with untilPullRequest once that pull request has merged; attention asks (unmet_hold) when that can no longer happen, or the pull request cannot be read. Runs already running or paused continue: runPause, runCancel or runAbandon stops one. Keep hold.setId from its result: holdWithdraw with the same scope and that setId removes only this hold. With alreadySet true the hold, and its setId, are whoever set it first: do not withdraw it',
      failure: 'Failed to set the hold',
    },
  },
  holdAllow: {
    resource: 'hold',
    action: 'allow',
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      takesAs: true,
      input: {
        ...HOLD_TARGET,
        project: { ...HOLD_TARGET.project, required: true },
        ...HOLD_REASON,
      },
      noProjectScope: HOLD_SCOPE,
    },
    http: {
      method: 'post',
      summary: `Allow a project or an item through every broader hold that keeps it, but for a hold set with untilItem or untilPullRequest, which refuses the allow, ${DRAINS}`,
      failure: 'Failed to allow through the hold',
    },
  },
  holdWithdraw: {
    resource: 'hold',
    action: 'withdraw',
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      input: {
        ...HOLD_TARGET,
        ...HOLD_INSTALL,
        run: {
          kind: 'string',
          value: '<run-id>',
          description:
            'The ended run the engine held because its commands were not confirmed stopped; withdraw once you have stopped them',
        },
        setId: {
          kind: 'string',
          value: '<id>',
          description:
            'Withdraw only the hold whose setId, as `hold list` shows it, is this one; a hold set with --until-item or --until-pull-request is withdrawn only this way',
        },
      },
      noProjectScope: HOLD_SCOPE,
    },
    http: {
      method: 'post',
      summary: `Withdraw the hold, or the allows, set on a project, an item in it, or with install the whole install, or the engine's hold on an ended run (run) whose host commands were not confirmed stopped, once they have stopped (with setId, only that set of the hold, the only way to withdraw one set with untilItem or untilPullRequest; without it, whoever set it), ${DRAINS}`,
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
      summary:
        'Every hold on the install, a project or an item, every allow through one, and every hold the engine set on an ended run whose host commands were not confirmed stopped',
      failure: 'Failed to read the holds',
    },
  },
});

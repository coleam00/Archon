import { userRoleSchema } from '@archon/core/schemas/user';
import { operationEntry } from './options';
import type { HelpGroup } from './types';

export const operatorHelp: HelpGroup = {
  entries: [
    {
      command: 'user',
      spec: 'user <list|role|link>',
      description: 'List users, link identities and manage roles as the operator',
    },
    operationEntry(
      'operatorTokenCreate',
      'Create a named operator token for HTTP and MCP callers; it is shown only once'
    ),
    operationEntry('operatorTokenList', 'List the live operator tokens by id and name'),
    operationEntry('operatorTokenRevoke', 'Revoke an operator token; its next request is refused'),
    operationEntry(
      'oauthGrantList',
      'List the OAuth grants hosted MCP clients hold, never a token'
    ),
    operationEntry(
      'oauthGrantRevoke',
      'Revoke an OAuth grant; its tokens are refused on their next use'
    ),
    operationEntry(
      'operatorWhoami',
      'Print who the call acts as: the name its writes record and its role'
    ),
    operationEntry('projectList', 'List registered projects (id, kind, name, key, path)'),
    {
      command: 'project',
      subcommand: 'config',
      spec: 'project config <id|name>',
      description: "Show a project's merged config with secrets removed (env key names only)",
    },
    operationEntry(
      'projectAdd',
      'Register a project before its first run: clone --url, or register --path in place\n(--folder for a directory to run in place, with or without git)'
    ),
    operationEntry('projectRename', 'Rename a project; refused when another project has the name'),
    operationEntry(
      'projectMove',
      'Move a project to another checkout path; refused on a held checkout or a storage move'
    ),
    operationEntry(
      'projectSet',
      "Set a project's base branch (--base-branch), or follow the remote default (--clear-base-branch)"
    ),
    operationEntry(
      'projectRemove',
      'Remove a project and its worktrees; refused (exit 2) while work holds its checkouts'
    ),
    {
      command: 'trigger',
      spec: 'trigger <fire|retry|drain|list|inspect|withdraw|recover-preparation|schedule>',
      description: 'Start configured workflows and inspect durable resource admission',
    },
    {
      command: 'event',
      spec: 'event <list|add|set|remove|source|move>',
      description:
        'List and change the event sources and bindings that start work;\na running watcher takes a change on its next pass',
    },
    operationEntry(
      'eventList',
      "List each project's event bindings: what each starts, how it is served, its last read and\nfault; its fire-only bindings with their command; and the watchers"
    ),
    operationEntry(
      'holdSet',
      'Hold new runs on a --project, an --item in it, or the whole --install;\nrunning runs continue. With --until-item, hold the --item only until that item has landed'
    ),
    operationEntry(
      'holdAllow',
      'Allow a project, or an --item in it, through every broader hold that keeps it,\nthen drain, so what that opens starts'
    ),
    operationEntry(
      'holdWithdraw',
      'Withdraw the hold, or the allows, on the --install, a --project or an --item in it,\nor the hold on an ended --run whose commands were not confirmed stopped,\nthen drain, so what it kept starts'
    ),
    operationEntry(
      'holdList',
      'List every hold, every allow through one, and the holds on ended runs'
    ),
    operationEntry(
      'credentialUse',
      'Set (--name) or --clear the AI credential the install, or a --project, spends for a --vendor'
    ),
    operationEntry(
      'credentialList',
      'List stored AI credentials, never a value, and every default'
    ),
    operationEntry(
      'capacityList',
      "Show each resource's limit and its source, holders, the paused runs waiting for it\nand its queue (--resource <name> for one)"
    ),
    operationEntry(
      'capacitySet',
      'Set how many runs a resource admits at once in the install config, then drain, so queued\nstarts that now fit start; lowering it ends no running run'
    ),
    operationEntry(
      'capacityRelease',
      'Release a provider attempt that ai capacity lists, once you have verified its owner\nprocess is gone'
    ),
    {
      command: 'pack',
      subcommand: 'graph',
      spec: 'pack graph <pack>',
      description:
        "Show a pack's stages, their outcomes and the run-ended arrows between them,\neach active in this install or declared and inactive (--json for the read)",
      scopedFlags: [
        {
          spec: '--workflow-source <dir>',
          description: "Where the pack's workflows are found when it is not in the checkout",
        },
      ],
    },
    {
      command: 'pack',
      subcommand: 'bindings',
      spec: 'pack bindings <pack>',
      description:
        "Write a pack's recommended trigger bindings as files for one repository;\nwith --apply, also register them and bring its files and timers in step with the pack. Needs --repo; prints each default it uses",
      scopedFlags: [
        { spec: '--repo <host>/<owner>/<name>', description: 'The repository the bindings act on' },
        {
          spec: '--host <host-id>',
          description:
            "The execution host that runs the starts (default: the install's trigger host)",
        },
        {
          spec: '--run-as <user-id>',
          description: 'The Archon user the runs act as (default: yours, as trigger whoami prints)',
        },
        {
          spec: '--out <dir>',
          description:
            'Where the binding files are written (default: ~/.archon/bindings/<owner>/<name>)',
        },
        {
          spec: '--cwd <checkout>',
          description:
            'The checkout the runs launch in and the pack is read from (default: the checkout of --repo you are in)',
        },
        {
          spec: '--config <file>',
          description:
            "Default run config for the bindings' starts (model aliases); an item keeps its own",
        },
        {
          spec: '--workflow-source <dir>',
          description: "Where the pack's workflows are found when it is not in the checkout",
        },
        { spec: '--only <id,...>', description: 'Write only these bindings' },
        {
          spec: '--labellers <login,...>',
          description:
            'Only these forge logins start the label bindings; later applies keep the choice',
        },
        {
          spec: '--apply',
          description:
            "Register the pack's triggers and event bindings for --repo, with a GitHub event source if the install has none, and remove those it dropped, also from --out; an event binding you removed stays out and is named; unschedule its dropped timers and reschedule changed ones. A hand-written file is never touched, and one you edited is kept and named",
        },
        {
          spec: '--source <id>',
          description:
            'With --apply: the event source for event bindings the install does not have yet',
        },
        {
          spec: '--schedule',
          description: 'With --apply: also install the timers the pack added',
        },
        {
          spec: '--dry-run',
          description: 'With --apply: print the plan, schedules included, and change nothing',
        },
        {
          spec: '--force',
          description:
            'Replace binding files that already exist; with --apply, only those written by hand, never one you edited',
        },
      ],
    },
    {
      command: 'chat',
      spec: 'chat [--project <id|name|key>] <message>',
      description:
        "Send a message to the orchestrator. It acts on the current folder's registered project,\nunless --project names one",
    },
    {
      command: 'setup',
      spec: 'setup [--scope <home|project>]',
      description: 'Interactive setup wizard for credentials and config',
      scopedFlags: [
        {
          spec: '--scope <home|project>',
          description:
            'Write ~/.archon/.env (default) or <repo-root>/.archon/.env (requires a git repository)',
        },
      ],
    },
  ],
  scopedOnly: [
    {
      command: 'user',
      subcommand: 'list',
      spec: 'user list',
      description: 'List user ids, roles, display names and identities',
    },
    {
      command: 'user',
      subcommand: 'link',
      spec: 'user link <user-id> <platform>:<platform-user-id> [--move]',
      description: 'Link an identity to an existing user; --move reassigns a conflicting identity',
    },
    {
      command: 'user',
      subcommand: 'role',
      spec: `user role <id> <${userRoleSchema.options.join('|')}>`,
      description: 'Set a user role using the full user id',
    },
    {
      command: 'event',
      subcommand: 'add',
      spec: 'event add <file> [--source <id>] [--label <name>] [--labellers <login,...>]',
      description:
        'Register an event binding file, such as one pack bindings wrote; one already registered\ntakes the new binding and keeps its settings',
      scopedFlags: [
        { spec: '--source <id>', description: 'The event source it belongs to, when several are' },
        { spec: '--label <name>', description: 'Start on this label instead of its own' },
        {
          spec: '--labellers <login,...>',
          description: 'Only these forge logins start it by adding its label',
        },
      ],
    },
    {
      command: 'event',
      subcommand: 'set',
      spec: 'event set <binding-id> [--source <id>] [--label <name> | --no-label] [--labellers <login,...> | --no-labellers]',
      description: "Change a registered binding's settings",
      scopedFlags: [
        { spec: '--source <id>', description: 'The source of the binding, when two share its id' },
        { spec: '--label <name>', description: 'Start on this label instead of its own' },
        {
          spec: '--labellers <login,...>',
          description: 'Only these forge logins start it by adding its label',
        },
        { spec: '--no-label', description: 'Start on its own label again' },
        { spec: '--no-labellers', description: 'Drop the limit on who starts it' },
      ],
    },
    {
      command: 'event',
      subcommand: 'remove',
      spec: 'event remove <binding-id> [--source <id>]',
      description: 'Remove an event binding; work it already started keeps running',
      scopedFlags: [
        { spec: '--source <id>', description: 'The source of the binding, when two share its id' },
      ],
    },
    {
      command: 'event',
      subcommand: 'source add',
      spec: 'event source add <file>',
      description: 'Add an event source from its file',
    },
    {
      command: 'event',
      subcommand: 'source set',
      spec: 'event source set <id> [--every <seconds> | --no-observe] [--config <file>]',
      description: 'Change how often an event source is polled, or its config',
      scopedFlags: [
        { spec: '--every <seconds>', description: 'Poll it this often (at least 15)' },
        { spec: '--no-observe', description: 'Do not poll it: only its deliveries start work' },
        { spec: '--config <file>', description: "The source plugin's config, as JSON" },
      ],
    },
    {
      command: 'event',
      subcommand: 'source remove',
      spec: 'event source remove <id>',
      description: 'Remove an event source with no bindings left',
    },
    {
      command: 'event',
      subcommand: 'move',
      spec: 'event move [--from <file>] [--dry-run]',
      description:
        'Move the sources file ARCHON_WEBHOOK_SOURCES names into the files Archon owns, once,\nand stop the install naming it',
      scopedFlags: [
        { spec: '--from <file>', description: 'The file to move, when the install names several' },
        { spec: '--dry-run', description: 'Print what would move and change nothing' },
      ],
    },
    {
      command: 'trigger',
      subcommand: 'list',
      spec: 'trigger list [--limit <1-1000>]',
      description: 'List recent safe receipt summaries (default 50)',
    },
    {
      command: 'trigger',
      subcommand: 'fire',
      spec: 'trigger fire --binding <file> [--config <file>] [--model <name>=<spec>]... [--delivery-id <key>] [--inputs <file>] [--input <name>=<value>] [--item <key> | --no-item] [--priority]',
      description: 'Record a configured start and drain its execution host',
      scopedFlags: [
        {
          spec: '--delivery-id <key>',
          description: 'Deduplicate this delivery within the configured source',
        },
        { spec: '--inputs <file>', description: 'Read event input values from a JSON object' },
        {
          spec: '--input <name>=<value>',
          description: 'Set one event input as text; repeat per input. Not also in --inputs',
        },
        {
          spec: '--config <file>',
          description: "Run these starts on this run config layer, outranking the item's own",
        },
        {
          spec: '--model <name>=<spec>',
          description: 'Rebind a tier or an @alias for these starts; repeatable',
        },
      ],
    },
    {
      command: 'trigger',
      subcommand: 'drain',
      spec: 'trigger drain --host <host-id>',
      description: 'Prepare persisted bindings and admit eligible queued work',
    },
    {
      command: 'trigger',
      subcommand: 'add',
      spec: 'trigger add <file>',
      description: 'Place a trigger file in ARCHON_HOME/triggers without exposing a partial copy',
    },
    {
      command: 'trigger',
      subcommand: 'remove',
      spec: 'trigger remove <binding-id>',
      description:
        'Remove the trigger file with this binding id; work it already started keeps running',
    },
    {
      command: 'trigger',
      subcommand: 'check',
      spec: 'trigger check [--require-bindings]',
      description: 'Check every trigger binding and installed timer against the workflow it starts',
      scopedFlags: [
        {
          spec: '--require-bindings',
          description: 'Fail when no run-ended, run-failed or asks-settled binding is registered',
        },
      ],
    },
    {
      command: 'trigger',
      subcommand: 'inspect',
      spec: 'trigger inspect <receipt-or-request-id>',
      description: 'Show causal receipt, disposition, blockers, and recovery guidance',
    },
    operationEntry(
      'triggerRetry',
      "Start a refused start again from the start it recorded once its cause is fixed (--receipt), or finish a stopped run's hand-off once its trigger files read (--ref)"
    ),
    {
      command: 'trigger',
      subcommand: 'execute',
      spec: 'trigger execute <request-id> --host <host-id>',
      description: 'Explicitly claim and execute an admitted pending request',
    },
    operationEntry(
      'triggerWithdraw',
      'Withdraw a start that has not run: one not yet prepared, such as one a hold keeps, one waiting in its queue, or a refused one that stops no item, which leaves attention'
    ),
    operationEntry(
      'triggerRecoverPreparation',
      'Put a stuck preparation back to pending after confirming its recorded owner has stopped'
    ),
    {
      command: 'trigger',
      subcommand: 'schedule',
      spec: 'trigger schedule <install|remove|status> --config <file>',
      description: "Manage the binding's OS timer (launchd, systemd user timer, Task Scheduler)",
    },
    {
      command: 'trigger',
      subcommand: 'whoami',
      spec: 'trigger whoami',
      description: 'Print the Archon user ID to use as a binding runAsUserId',
    },
  ],
};

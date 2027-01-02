import { userRoleSchema } from '@archon/core/schemas/user';
import { groupEntry, operationEntry } from './options';
import type { CommandHelp, HelpEntry, HelpGroup } from './types';

const userCommands: CommandHelp[] = [
  {
    kind: 'command',
    command: 'user',
    subcommand: 'list',
    spec: 'user list',
    description: 'List user ids, roles, display names and identities',
    prints: 'tab-separated lines under a header: id, role, display name, identities',
  },
  {
    kind: 'command',
    command: 'user',
    subcommand: 'link',
    spec: 'user link <user-id> <platform>:<platform-user-id> [--move]',
    description: 'Link an identity to an existing user',
    prints: 'the user id and the identity, tab-separated',
    deletes: "with --move, the identity's link to the user that had it",
    scopedFlags: [{ spec: '--move', description: 'Take the identity from the user that has it' }],
  },
  {
    kind: 'command',
    command: 'user',
    subcommand: 'role',
    spec: `user role <id> <${userRoleSchema.options.join('|')}>`,
    description: 'Set a user role using the full user id',
    prints: 'the user id and the new role, tab-separated',
  },
];

const eventList = operationEntry(
  'eventList',
  "List each project's event bindings: what each starts, how it is served, its last read and\nfault; its clock rules with their next and last time; its attention rules with\ntheir last start and how many open entries wait, not counting any the last start\nwas told of; its fire-only bindings with their command; and the watchers"
);

const eventCommands: CommandHelp[] = [
  {
    kind: 'command',
    command: 'event',
    subcommand: 'add',
    spec: 'event add <file> [--source <id>] [--label <name>] [--labellers <login,...>] [--json]',
    description:
      'Register an event binding file, such as one pack bindings wrote; one already registered\ntakes the new binding and keeps its settings',
    prints:
      'the binding, its source and its file;\nwith --json, { ok, action, ... } with the same facts',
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
    kind: 'command',
    command: 'event',
    subcommand: 'set',
    spec: 'event set <binding-id> [--source <id>] [--label <name> | --no-label] [--labellers <login,...> | --no-labellers] [--json]',
    description: "Change a registered binding's settings",
    prints:
      'the binding and its file;\nwith --json, { ok, action, ... } with the same facts and its settings',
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
    kind: 'command',
    command: 'event',
    subcommand: 'remove',
    spec: 'event remove <binding-id> [--source <id>] [--json]',
    description: 'Remove an event binding; work it already started keeps running',
    prints:
      'the binding and the file it removed;\nwith --json, { ok, action, ... } with the same facts',
    deletes: "the binding's file, with its settings",
    scopedFlags: [
      { spec: '--source <id>', description: 'The source of the binding, when two share its id' },
    ],
  },
  {
    kind: 'command',
    command: 'event',
    subcommand: 'source add',
    spec: 'event source add <file> [--json]',
    description: 'Add an event source from its file',
    prints: 'the source and its file;\nwith --json, { ok, action, ... } with the same facts',
  },
  {
    kind: 'command',
    command: 'event',
    subcommand: 'source set',
    spec: 'event source set <id> [--every <seconds> | --no-observe] [--config <file>] [--json]',
    description: 'Change how often an event source is polled, or its config',
    prints:
      'the source, how often it is polled and its file;\nwith --json, { ok, action, ... } with the same facts',
    scopedFlags: [
      { spec: '--every <seconds>', description: 'Poll it this often (at least 15)' },
      { spec: '--no-observe', description: 'Do not poll it: only its deliveries start work' },
      { spec: '--config <file>', description: "The source plugin's config, as JSON" },
    ],
  },
  {
    kind: 'command',
    command: 'event',
    subcommand: 'source remove',
    spec: 'event source remove <id> [--json]',
    description: 'Remove an event source with no bindings left',
    prints:
      'the source and the file it removed;\nwith --json, { ok, action, ... } with the same facts',
    deletes: "the source's file",
  },
  {
    kind: 'command',
    command: 'event',
    subcommand: 'move',
    spec: 'event move [--from <file>] [--dry-run] [--json]',
    description:
      'Move the sources file ARCHON_WEBHOOK_SOURCES names into the files Archon owns, once,\nand stop the install naming it',
    prints:
      'the files it moved, each source and binding it added or kept, and what is left for you;\nwith --json, { ok, action, ... } with the same facts',
    deletes:
      "no file: it renames the old one to end in .moved. It removes the ARCHON_WEBHOOK_SOURCES line\nfrom the home's .env and the --sources argument from the wake job",
    scopedFlags: [
      { spec: '--from <file>', description: 'The file to move, when the install names several' },
      { spec: '--dry-run', description: 'Print what would move and change nothing' },
    ],
  },
];

/** `trigger` prints JSON whether or not `--json` is given; the flag only moves a failure's error. */
const ONE_DOCUMENT = 'one JSON document, with or without --json:';
const ON_FAILURE =
  ';\nwhen it cannot run, only an error on stderr, or with --json { ok: false, error }';

const triggerCommands: HelpEntry[] = [
  {
    kind: 'command',
    command: 'trigger',
    subcommand: 'list',
    spec: 'trigger list [--limit <1-1000>] [--json]',
    description: 'List recent safe receipt summaries',
    prints: `${ONE_DOCUMENT} an array of receipts${ON_FAILURE}`,
    scopedFlags: [{ spec: '--limit <1-1000>', description: 'Max receipts (default 50)' }],
  },
  {
    kind: 'command',
    command: 'trigger',
    subcommand: 'fire',
    spec: 'trigger fire (--rule [<pack>/]<rule> [--project <project>] | --binding <file>) [--config <file>] [--model <name>=<spec>]... [--delivery-id <key>] [--inputs <file>] [--input <name>=<value>] [--item <key> | --no-item] [--priority] [--json]',
    description: 'Record a configured start and drain its execution host',
    prints: `${ONE_DOCUMENT} the receipt with each binding and what became of its start${ON_FAILURE}`,
    scopedFlags: [
      {
        spec: '--rule [<pack>/]<rule>',
        description:
          "Fire this rule of a pack: one registered in ARCHON_HOME/triggers or by an installed\ntimer. In a run, the pack may be left out: it is the calling node's",
      },
      {
        spec: '--project <project>',
        description:
          "With --rule: the project it is registered for, by id, name or key (default in a run: the\nrun's; required outside one)",
      },
      {
        spec: '--binding <file>',
        description: 'Fire this binding file, for one no pack registered',
      },
      {
        spec: '--delivery-id <key>',
        description:
          'Deduplicate this delivery within the configured source: a repeat starts nothing, answers\nfor the first start, and fails when that was refused or its run failed or was cancelled',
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
    kind: 'command',
    command: 'trigger',
    subcommand: 'drain',
    spec: 'trigger drain --host <host-id> [--json]',
    description: 'Prepare persisted bindings and admit eligible queued work',
    prints: `${ONE_DOCUMENT} { hostId, drained, holds, startedRuns, refusedStarts, retryingStarts, error? }${ON_FAILURE}`,
    scopedFlags: [
      { spec: '--host <host-id>', description: 'The execution host to drain (required)' },
    ],
  },
  {
    kind: 'command',
    command: 'trigger',
    subcommand: 'add',
    spec: 'trigger add <file> [--json]',
    description:
      'Place a trigger file in ARCHON_HOME/triggers without exposing a partial copy; a file that\ndoes not read is not placed, and the command fails',
    prints: `${ONE_DOCUMENT} { added: <path> }, with clock: { next, timeZone } for a clock rule and attention: { minIntervalSeconds } for an attention rule${ON_FAILURE}`,
    deletes: 'a trigger file of the same name already there, which it replaces',
  },
  {
    kind: 'command',
    command: 'trigger',
    subcommand: 'set',
    spec: 'trigger set <binding-id> [--at <HH:MM,...>] [--days <days>] [--time-zone <zone>] [--json]',
    description:
      'Change when a registered clock rule starts, at least one of its times, days and time zone;\npack bindings --apply keeps the choice',
    prints: `${ONE_DOCUMENT} { set: <path>, settings, clock: { next, timeZone } }${ON_FAILURE}`,
    scopedFlags: [
      { spec: '--at <HH:MM,...>', description: 'The times of day, such as 07:30 or 07:00,13:30' },
      {
        spec: '--days <days>',
        description:
          'daily, weekdays, weekdays by name such as monday,thursday, or a day of the month:\n1 to 28 or last',
      },
      {
        spec: '--time-zone <zone>',
        description: 'The IANA time zone the times are in, such as Europe/Stockholm',
      },
    ],
  },
  {
    kind: 'command',
    command: 'trigger',
    subcommand: 'remove',
    spec: 'trigger remove <binding-id> [--json]',
    description:
      'Remove the trigger file with this binding id; work it already started keeps running',
    prints: `${ONE_DOCUMENT} { removed: <path> }${ON_FAILURE}`,
    deletes:
      'the trigger file. An installed timer stays, and trigger schedule remove reads this file, so\nrun that first',
  },
  {
    kind: 'command',
    command: 'trigger',
    subcommand: 'check',
    spec: 'trigger check [--require-bindings] [--json]',
    description: 'Check every trigger binding and installed timer against the workflow it starts',
    prints: `${ONE_DOCUMENT} each binding, timer and event source with its problems, also when\nthe check fails; why it fails goes to stderr${ON_FAILURE}`,
    scopedFlags: [
      {
        spec: '--require-bindings',
        description: 'Fail when no run-ended, run-failed or asks-settled binding is registered',
      },
    ],
  },
  operationEntry(
    'triggerRetryHandOff',
    "Finish a stopped run's hand-off once the trigger files it could not read when it completed read again"
  ),
  {
    kind: 'command',
    command: 'trigger',
    subcommand: 'schedule',
    spec: 'trigger schedule <install|remove|status> --binding <file> [--json]',
    description: "Manage the binding's OS timer (launchd, systemd user timer, Task Scheduler)",
    prints: `${ONE_DOCUMENT} { bindingId, schedule }, and for remove whether there was a timer,\nfor status the installed job${ON_FAILURE}`,
    deletes: 'with remove, the timer; the binding file stays',
    scopedFlags: [
      { spec: '--binding <file>', description: 'The binding file whose timer it is (required)' },
      { spec: '--config <file>', description: 'The older spelling of --binding' },
    ],
  },
  {
    kind: 'command',
    command: 'trigger',
    subcommand: 'whoami',
    spec: 'trigger whoami [--json]',
    description: 'Print the Archon user ID to use as a binding runAsUserId',
    prints: `${ONE_DOCUMENT} the user and the install's trigger host${ON_FAILURE}`,
  },
];

const startCommands: HelpEntry[] = [
  {
    kind: 'command',
    command: 'start',
    subcommand: 'inspect',
    spec: 'start inspect <start-or-receipt-id> [--json]',
    description:
      'Show where a start stands, what it recorded, what blocks it and how to recover it',
    prints: `${ONE_DOCUMENT} the start with its request and run, or the receipt with every start it made${ON_FAILURE}`,
  },
  operationEntry(
    'startRetry',
    'Start a refused start again once its cause is fixed, or every message a rule refused for one fault (--same-fault)'
  ),
  operationEntry(
    'startWithdraw',
    'Withdraw a start that has not run: one not yet prepared, such as one a hold keeps, one waiting in its queue, or a refused one that is not the newest thing on a quiet item, which leaves attention'
  ),
  {
    kind: 'command',
    command: 'start',
    subcommand: 'execute',
    spec: 'start execute <start-id> --host <host-id>',
    description: 'Run an admitted start that no process runs',
    prints: 'the output of the run, until it ends',
    scopedFlags: [{ spec: '--host <host-id>', description: "The start's host (required)" }],
  },
  operationEntry(
    'startRecoverPreparation',
    'Put a stuck preparation back to pending after confirming its recorded owner has stopped'
  ),
];

export const operatorHelp: HelpGroup = {
  entries: [
    groupEntry(
      'user',
      'List users, link identities and manage roles as the operator',
      userCommands
    ),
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
      kind: 'command',
      command: 'project',
      subcommand: 'config',
      spec: 'project config <id|name|key> [--json]',
      description:
        "Show a project's merged config, by id, name or key, with secrets removed (env key names only)",
      prints: 'the config as YAML; with --json, the same as one JSON document',
    },
    operationEntry(
      'projectAdd',
      'Register a project before its first run: clone --url, or register --path in place\n(--folder for a directory to run in place, with or without git). A taken name or storage folder\nis not refused: a new project gets the first free suffix, such as owner/repo-2, _local/<name>-2\nfor a repository without an owner, or <name>-2 for a folder project'
    ),
    operationEntry('projectRename', 'Rename a project; refused when another project has the name'),
    operationEntry(
      'projectMove',
      'Move a project to another checkout path; refused on a held checkout or a storage move.\nReconnects its worktrees whose repository is gone, as after the folder was renamed, and\nleaves one that works with another checkout alone: reconnectedWorktrees and\nunlinkedWorktrees name them. Repeat it on the current path to reconnect them later, or to\nrecord a git remote that lost its SSH port'
    ),
    operationEntry(
      'projectSet',
      "Set a project's base branch (--base-branch), or follow the remote default (--clear-base-branch)"
    ),
    operationEntry(
      'projectRemove',
      'Remove a project and its worktrees; refused while work holds its checkouts'
    ),
    operationEntry(
      'projectEnvSet',
      "Set a project's environment variable for its runs, such as a secret, or replace its value"
    ),
    operationEntry('projectEnvList', "List a project's environment variables, by name only"),
    operationEntry('projectEnvUnset', "Remove a project's environment variable"),
    groupEntry(
      'trigger',
      'Start configured workflows and inspect durable resource admission',
      triggerCommands
    ),
    groupEntry('start', 'Inspect, retry, withdraw or run one start by its id', startCommands),
    groupEntry(
      'event',
      'List and change the event sources and bindings that start work;\na running watcher takes a change on its next pass',
      [eventList, ...eventCommands]
    ),
    eventList,
    operationEntry(
      'holdSet',
      'Hold new runs on a --project, an --item in it, or the whole --install;\nrunning runs continue. With --until-item or --until-pull-request, hold the --item\nonly until that item has landed or that pull request has merged'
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
      "Show each resource's limit and its source, holders, the paused runs waiting for it\nits queue in the order it is admitted and the items in work under its items limit\n(--resource <name> for one), then each provider attempt holding concurrency.providers capacity, with its id and owner"
    ),
    operationEntry(
      'capacitySet',
      'Set in the install config how many runs a resource admits at once (--limit) or how many items\nmay be in work on it (--items), then drain, so queued starts that now fit start; lowering a\nnumber ends no running run'
    ),
    operationEntry(
      'capacityRelease',
      'Release a provider attempt that capacity list lists, once you have verified its owner\nprocess is gone'
    ),
    {
      kind: 'command',
      command: 'pack',
      subcommand: 'graph',
      spec: 'pack graph <pack> [--json]',
      description:
        "Show a pack's stages, their outcomes and the run-ended and asks-settled arrows between them,\neach active in this install or declared and inactive, and which model each role of a stage runs\non for the registered rules that start it, with where that was set",
      prints:
        'the stages, groups, arrows, role models and what did not load;\nwith --json, the same as one JSON document',
      scopedFlags: [
        {
          spec: '--workflow-source <dir>',
          description:
            "Where the pack's workflows are found when it is not in the checkout;\nin a pack folder, those Git ignores are left out, as in a run",
        },
      ],
    },
    {
      kind: 'command',
      command: 'pack',
      subcommand: 'bindings',
      spec: 'pack bindings <pack> --repo <host>/<owner>/<name> [--json]',
      description:
        "Write a pack's recommended trigger bindings as files for one repository;\nwith --apply, also register them and bring its files and timers in step with the pack. Needs --repo; prints each default it uses",
      prints:
        'the values it defaulted, the files it wrote, with --apply each change to triggers, events\nand timers and the next time of each clock rule, and what to do next; with --json, { pack, defaulted, written, applied, ... }',
      deletes:
        'with --apply, the triggers, event bindings, --out files and timers of bindings the pack\ndropped and of the name the repository had before a rename, never a file written or edited by hand. --force replaces binding files that already\nexist; see its row',
      scopedFlags: [
        {
          spec: '--repo <host>/<owner>/<name>',
          description:
            'The repository the bindings act on. The host may carry a port, as in nas.example:3864/acme/widgets',
        },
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
            'The checkout the runs launch in and the pack is read from (default: the checkout of --repo you are in).\nThe relative paths of the other flags are read from it, or from the current directory without it',
        },
        {
          spec: '--config <file>',
          description:
            "Default run config for the bindings' starts (model aliases); an item keeps its own",
        },
        {
          spec: '--workflow-source <dir>',
          description:
            "Where the pack's workflows are found when it is not in the checkout;\nin a pack folder, those Git ignores are left out, as in a run",
        },
        { spec: '--only <id,...>', description: 'Write only these bindings' },
        {
          spec: '--labellers <login,...>',
          description:
            'Only these forge logins start the label bindings; later applies keep the choice',
        },
        {
          spec: '--time-zone <zone>',
          description:
            "The IANA time zone of the clock bindings (default: this machine's); later applies keep the choice",
        },
        {
          spec: '--apply',
          description:
            "Register the pack's triggers and event bindings for --repo, with a GitHub event source if the install has none, and remove those it dropped, also from --out; a binding you removed stays out and is named; unschedule its dropped timers and reschedule changed ones. A hand-written file is never touched, and one you edited is kept and named",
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
      kind: 'command',
      command: 'chat',
      spec: 'chat [--project <id|name|key>] <message>',
      description:
        "Send a message to the orchestrator. It acts on the current folder's registered project,\nunless --project names one",
      prints: "the agent's reply, then the output of each run the message started, until it ends",
      scopedFlags: [
        { spec: '--project <id|name|key>', description: 'The project the message is about' },
      ],
    },
    {
      kind: 'command',
      command: 'setup',
      spec: 'setup [--scope <home|project>]',
      description: 'Interactive setup wizard for credentials and config',
      prints: 'the questions, then the file it wrote and its backup',
      deletes:
        "with --force, every saved value the answers leave out; without it, the saved values you\nchoose to replace. The env file is backed up beside itself first. When you let it add the\nskill, it replaces the project's archon-cli skill folder, as skill add does",
      scopedFlags: [
        {
          spec: '--scope <home|project>',
          description:
            'Write ~/.archon/.env (default) or <repo-root>/.archon/.env (requires a git repository)',
        },
      ],
    },
  ],
  scopedOnly: [...userCommands, ...eventCommands, ...triggerCommands, ...startCommands],
};

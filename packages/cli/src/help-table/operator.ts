import { userRoleSchema } from '@archon/core/schemas/user';
import type { HelpGroup } from './types';

export const operatorHelp: HelpGroup = {
  entries: [
    {
      command: 'user',
      spec: 'user <list|role|link>',
      description: 'List users, link identities and manage roles as the operator',
    },
    {
      command: 'project',
      subcommand: 'list',
      spec: 'project list',
      description: 'List registered projects (id, kind, name, key, path)',
    },
    {
      command: 'project',
      subcommand: 'add',
      spec: 'project add [path]',
      description:
        'Register a project (this checkout, or path) before its first run; --folder for a non-git directory',
    },
    {
      command: 'project',
      subcommand: 'config',
      spec: 'project config <id|name>',
      description: "Show a project's merged config with secrets removed (env key names only)",
    },
    {
      command: 'trigger',
      spec: 'trigger <fire|retry|drain|list|inspect|withdraw|recover-preparation|schedule>',
      description: 'Start configured workflows and inspect durable resource admission',
    },
    {
      command: 'hold',
      subcommand: 'set',
      spec: 'hold set',
      description:
        'Hold new runs on the install, a --project or an --item in it; running runs continue',
      scopedFlags: [
        {
          spec: '--project <id|name|key>',
          description: 'The registered project (omit for the install)',
        },
        {
          spec: '--item <key>',
          description: 'With --project: the item, and the items part_of it',
        },
        { spec: '--reason <text>', description: 'Why, recorded with the hold' },
        {
          spec: '--data-file <path|->',
          description: 'Instead of the flags: { project?, item?, reason? } as JSON',
        },
      ],
    },
    {
      command: 'hold',
      subcommand: 'allow',
      spec: 'hold allow',
      description:
        'Allow a --project, or an --item in it, through every broader hold that keeps it,\nand start what that opens',
      scopedFlags: [
        { spec: '--project <id|name|key>', description: 'The registered project (required)' },
        { spec: '--item <key>', description: 'The item in --project, and the items part_of it' },
        { spec: '--reason <text>', description: 'Why, recorded with the allow' },
        {
          spec: '--data-file <path|->',
          description: 'Instead of the flags: { project, item?, reason? } as JSON',
        },
      ],
    },
    {
      command: 'hold',
      subcommand: 'lift',
      spec: 'hold lift',
      description:
        'Lift the hold, or the allows, on the install, a --project or an --item in it,\nand start what it kept',
      scopedFlags: [
        {
          spec: '--project <id|name|key>',
          description: 'The registered project (omit for the install)',
        },
        { spec: '--item <key>', description: 'With --project: the item' },
        {
          spec: '--data-file <path|->',
          description: 'Instead of the flags: { project?, item? } as JSON',
        },
      ],
    },
    {
      command: 'hold',
      subcommand: 'list',
      spec: 'hold list',
      description: 'List every hold and every allow through one',
    },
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
        "Write a pack's recommended trigger bindings as files for one repository;\nwith --apply, also bring its triggers, files and timers in step with the pack. Needs --repo; prints each default it uses",
      scopedFlags: [
        { spec: '--repo <host>/<owner>/<name>', description: 'The repository the bindings act on' },
        {
          spec: '--host <host-id>',
          description:
            "The execution host that runs the starts (default: this machine's host name)",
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
          description: 'Only these forge logins start the label bindings written',
        },
        {
          spec: '--apply',
          description:
            "Make ARCHON_HOME/triggers hold exactly the pack's run-ended and asks-settled files for --repo, remove its dropped files from --out, unschedule its dropped timers and reschedule changed ones, and name dropped event bindings; a hand-written file or timer is never touched",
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
            'Replace binding files that already exist; with --apply, also hand-written files at the paths the pack writes',
        },
      ],
    },
    { command: 'chat', spec: 'chat <message>', description: 'Send a message to the orchestrator' },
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
    {
      command: 'trigger',
      subcommand: 'retry',
      spec: 'trigger retry <receipt-id> [<binding-id>]',
      description:
        'Start a refused run-ended, run-failed or asks-settled start again once its cause is fixed',
    },
    {
      command: 'trigger',
      subcommand: 'execute',
      spec: 'trigger execute <request-id> --host <host-id>',
      description: 'Explicitly claim and execute an admitted pending request',
    },
    {
      command: 'trigger',
      subcommand: 'withdraw',
      spec: 'trigger withdraw <queued-request-id>',
      description: 'Withdraw untouched queued work and release its captured source',
    },
    {
      command: 'trigger',
      subcommand: 'recover-preparation',
      spec: 'trigger recover-preparation <receipt> <binding> --owner <owner-id> --yes',
      description: 'Reset preparation after confirming its exact recorded owner has stopped',
    },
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

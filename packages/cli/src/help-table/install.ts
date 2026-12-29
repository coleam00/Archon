import { type AttachmentCommand, attachmentCommands } from '../attachment-commands';
import type { CommandHelp, FlagHelp, HelpGroup } from './types';

function attachmentHelp(command: keyof typeof attachmentCommands): CommandHelp[] {
  return Object.entries<AttachmentCommand>(attachmentCommands[command]).map(
    ([subcommand, entry]) => ({
      ...entry,
      kind: 'command',
      command,
      subcommand,
      spec: `${command} ${subcommand} ${entry.args}`.trimEnd(),
    })
  );
}

/** What `ai default --scope user` reaches. The command prints it when it sets one. */
export const USER_DEFAULT_COVERAGE = [
  'A --scope user default covers chat and, for claude and codex, the tiers nobody has set, unless --config sets an assistant.',
  'A workflow node uses the install or repo default when it, its workflow and --config give no provider.',
] as const;

const scopeFlag: FlagHelp = {
  spec: '--scope <user|install>',
  description: "install (default): the install's config; user: only yours",
};
const effortFlag: FlagHelp = {
  spec: '--effort <e>',
  description: 'The reasoning effort to run it at; one the provider does not have is refused',
};
const nameFlag = (description: string): FlagHelp => ({ spec: '--name <n>', description });

/** What a --scope user write to your tiers or aliases removes besides the one it is about. */
const invalidPrefs = (stored: 'tiers' | 'aliases'): string =>
  `with --scope user, any of your other stored ${stored} that is not valid, naming it`;

export const installHelp: HelpGroup = {
  entries: [
    {
      kind: 'command',
      command: 'serve',
      spec: 'serve',
      description: 'Start the web UI server (binary installs download server and UI on first run)',
      prints: "the server's log, until it stops; a binary install prints each download first",
      deletes:
        "on its cleanup schedule, also with --no-wake: worktrees that are merged or stale, and ended\nruns' worktrees whose commits are all on the remote, each with its local branch when that is\nmerged or Archon created it; old chat sessions; and the files and streamed provider events of\nruns that ended more than retention.days ago, whose rows stay",
    },
    ...attachmentHelp('skill'),
    ...attachmentHelp('provider'),
    ...attachmentHelp('plugin'),
    {
      kind: 'command',
      command: 'doctor',
      spec: 'doctor [--json]',
      description:
        'Verify installed provider diagnostics, DB, and adapters. Not only a read: it refreshes each\nsubscription login stored in Archon that has expired or expires within five minutes and saves\nthe new grant, and when it checks Pi it runs the key commands Pi is configured with',
      prints:
        'one line per check, then how many failed; with --json, { ok, directory, checks }: each check\nhas check, label, status (pass, warn, fail or skip), message and fixes, a list of what to do.\nWhen fixes is empty, the message can still say what to do',
    },
    {
      kind: 'command',
      command: 'update',
      spec: 'update [--json]',
      description:
        'Update a source, quick-installer or Homebrew install: hold new starts, wait for live runs,\nback up, move to the new code, check, and withdraw only the hold it set; Docker is told what to run',
      prints:
        'each step and what came of it, what to restart, and after a failure how to go on or back;\nwith --json, the same as one JSON document',
      deletes:
        'a quick-installer update replaces the binary, keeps the old one beside it and deletes the one\nkept by the update before. Installed first-party plugins move to the new version',
      scopedFlags: [
        {
          spec: '--dry-run',
          description: 'Print the plan; change nothing installed (Homebrew still runs brew update)',
        },
        {
          spec: '--ref <ref>',
          description:
            "Source: a commit the checkout knows (default: its branch's upstream). Quick installer: a release tag such as v0.20.0 (default: the latest release)",
        },
        {
          spec: '--backup-dir <dir>',
          description:
            'Where the backup of the database and operator files goes (default: <home>-backups, beside the home)',
        },
        {
          spec: '--database-backed-up',
          description: 'PostgreSQL: you took a backup, which the update cannot take',
        },
        {
          spec: '--wait-minutes <n>',
          description: 'How long to wait for live runs to end (default: 60)',
        },
        {
          spec: '--workflow-source <path>',
          description: 'Also validate the workflows of this pack source',
        },
      ],
    },
    {
      kind: 'command',
      command: 'auth',
      subcommand: 'github',
      spec: 'auth github',
      description: 'Connect your GitHub identity via device flow (multi-user installs)',
      prints: 'the address and code to enter, then the GitHub login it connected',
      deletes: 'the GitHub tokens stored for you before, which it replaces',
    },
    {
      kind: 'command',
      command: 'ai',
      subcommand: 'key',
      spec: 'ai key set <vendor> --name <n>',
      description: 'Store a named AI API key for the install (key read from prompt/stdin)',
      prints: 'the vendor and name it stored, never the key',
      deletes: 'a credential of the same vendor and name, which it replaces',
      scopedFlags: [nameFlag('The name to store it under (required)')],
    },
    {
      kind: 'command',
      command: 'ai',
      subcommand: 'login',
      spec: 'ai login <vendor> --name <n> [--token]',
      description: 'Store a named Claude, ChatGPT/Codex, or Copilot subscription',
      prints: 'the address to visit, then the vendor and name it stored, never the credential',
      deletes: 'a credential of the same vendor and name, which it replaces',
      scopedFlags: [
        nameFlag('The name to store it under (required)'),
        {
          spec: '--token',
          description: 'Import a Claude setup token, read from a prompt or stdin',
        },
      ],
    },
    {
      kind: 'command',
      command: 'ai',
      subcommand: 'logout',
      spec: 'ai logout <vendor> --name <n>',
      description: 'Remove a stored AI credential',
      prints: 'the vendor and name it removed, and each default that still names it',
      deletes: 'the stored credential',
      scopedFlags: [nameFlag('The name it is stored under (required)')],
    },
    {
      kind: 'command',
      command: 'ai',
      subcommand: 'tier',
      spec: 'ai tier set <t> <p> <m> [--effort <e>] [--scope <user|install>]',
      description: 'Set a model tier (small/medium/large) → provider/model',
      prints: 'the tier and what it now runs',
      deletes: invalidPrefs('tiers'),
      scopedFlags: [effortFlag, scopeFlag],
    },
    {
      kind: 'command',
      command: 'ai',
      subcommand: 'tier',
      spec: 'ai tier list [--json]',
      description: 'Show configured tiers (install + yours) vs built-in defaults',
      prints:
        'each tier and what it runs; with --json, { defaultAssistant, userDefaultAssistant, tiers }',
    },
    {
      kind: 'command',
      command: 'ai',
      subcommand: 'tier',
      spec: 'ai tier unset <tier> [--scope <user|install>]',
      description: 'Unset a tier override (built-ins: claude/codex only)',
      prints: 'the tier and what it falls back to',
      deletes: `the setting; ${invalidPrefs('tiers')}`,
      scopedFlags: [scopeFlag],
    },
    {
      kind: 'command',
      command: 'ai',
      subcommand: 'alias',
      spec: 'ai alias set <@n> <p> <m> [--effort <e>] [--scope <user|install>]',
      description: 'Set a @custom model alias',
      prints: 'the alias and what it now runs',
      deletes: invalidPrefs('aliases'),
      scopedFlags: [effortFlag, scopeFlag],
    },
    {
      kind: 'command',
      command: 'ai',
      subcommand: 'alias',
      spec: 'ai alias list [--json]',
      description: 'Show configured @custom aliases (install + yours)',
      prints: 'each alias and what it runs; with --json, { aliases }',
    },
    {
      kind: 'command',
      command: 'ai',
      subcommand: 'alias',
      spec: 'ai alias unset <@name> [--scope <user|install>]',
      description: 'Remove a @custom alias',
      prints: 'the alias it removed',
      deletes: `the alias; ${invalidPrefs('aliases')}`,
      scopedFlags: [scopeFlag],
    },
    {
      kind: 'command',
      command: 'ai',
      subcommand: 'capacity',
      spec: 'ai capacity [list] [--json]',
      description: 'Show provider attempts holding concurrency.providers capacity',
      prints: 'each attempt, its provider, owner and since when; with --json, { holders }',
    },
    {
      kind: 'command',
      command: 'ai',
      subcommand: 'default',
      spec: 'ai default <p> [<model>] [--scope <user|install>]',
      description: `Set the default assistant (+ chat model)\n${USER_DEFAULT_COVERAGE.join('\n')}`,
      prints: 'the default it set, and with --scope user what that covers',
      deletes: 'with --scope user and no model, the model pinned to your previous default',
      scopedFlags: [scopeFlag],
    },
    {
      kind: 'command',
      command: 'telemetry',
      subcommand: 'status',
      spec: 'telemetry status',
      description: 'Show anonymous telemetry state (enabled, reason, ID, host)',
      prints: 'whether it is enabled, why not, the ID, the host and where the key comes from',
    },
    {
      kind: 'command',
      command: 'telemetry',
      subcommand: 'reset',
      spec: 'telemetry reset',
      description: 'Rotate the anonymous install UUID',
      prints: 'the new ID',
      deletes: 'the old ID, which cannot be recovered',
    },
    {
      kind: 'command',
      command: 'telemetry',
      subcommand: 'no-match',
      spec: 'telemetry no-match',
      description: 'Record an agent decision that no workflow fits',
      prints: 'that the decision was recorded',
    },
  ],
};

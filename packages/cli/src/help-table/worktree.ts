import type { HelpGroup } from './types';

export const worktreeHelp: HelpGroup = {
  entries: [
    {
      command: 'isolation',
      subcommand: 'list',
      spec: 'isolation list [--json]',
      description: 'List all active worktrees/environments',
    },
    {
      command: 'isolation',
      subcommand: 'cleanup',
      spec: 'isolation cleanup --days <n> [--json]',
      description:
        'Remove eligible worktrees inactive for n+ days, and containers created n+ days ago',
    },
    {
      command: 'isolation',
      subcommand: 'cleanup',
      spec: 'isolation cleanup --merged [--json]',
      description:
        "Remove merged worktrees, and ended runs' worktrees whose commits are all on the remote",
    },
    {
      command: 'isolation',
      subcommand: 'cleanup schedule',
      spec: 'isolation cleanup schedule install|remove|status',
      description: 'Manage the OS timer that runs the merged cleanup',
      scopedFlags: [
        {
          spec: 'install --interval <seconds>',
          description: 'Timer interval (positive integer, default: 21600)',
        },
      ],
    },
    {
      command: 'complete',
      spec: 'complete <branch> [...]',
      description: 'Remove worktree and local branch; retain remote branch',
    },
  ],
};

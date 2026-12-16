import { operationEntry } from './options';
import type { HelpGroup } from './types';

export const worktreeHelp: HelpGroup = {
  entries: [
    operationEntry('isolationList', 'List all active worktrees/environments'),
    operationEntry(
      'isolationCleanupStale',
      'Remove eligible worktrees inactive for n+ days, and containers created n+ days ago'
    ),
    operationEntry(
      'isolationCleanupMerged',
      "Remove merged worktrees, and ended runs' worktrees whose commits are all on the remote"
    ),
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

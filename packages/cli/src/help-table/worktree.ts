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
    operationEntry(
      'isolationComplete',
      "Remove a branch's worktree and local branch; keep its remote branch"
    ),
    {
      kind: 'command',
      command: 'isolation',
      subcommand: 'cleanup schedule',
      spec: 'isolation cleanup schedule install|remove|status [--json]',
      description: 'Manage the OS timer that runs the merged cleanup',
      prints:
        'what it did, or for status the timer, how its last run ended and why it failed;\nwith --json, { ok, action, ... } with the same facts',
      deletes:
        'with remove, the timer and its last-result record. Each timed run removes what\nisolation cleanup --merged removes',
      scopedFlags: [
        {
          spec: 'install --interval <seconds>',
          description: 'Timer interval (positive integer, default: 21600)',
        },
      ],
    },
  ],
};

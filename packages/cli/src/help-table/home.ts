import type { HelpGroup } from './types';

export const homeHelp: HelpGroup = {
  entries: [
    {
      command: 'home',
      subcommand: 'status',
      spec: 'home status',
      description: 'Show what the home holds per project and what the next retention pass frees',
    },
    {
      command: 'home',
      subcommand: 'backup',
      spec: 'home backup --to <dir>',
      description:
        'Back up the database and the operator files to a new directory under <dir>, while the install runs',
      scopedFlags: [
        {
          spec: '--inside-home',
          description: 'Allow <dir> inside the home, which deleting the home would delete too',
        },
        {
          spec: '--data-file <path|->',
          description: 'Instead of flags: { to, inside-home? } as JSON',
        },
      ],
    },
    {
      command: 'home',
      subcommand: 'backups',
      spec: 'home backups --from <dir>',
      description:
        'List the backups in <dir>: when, by which install and version, and what each holds',
      scopedFlags: [
        { spec: '--data-file <path|->', description: 'Instead of --from: { from } as JSON' },
      ],
    },
  ],
};

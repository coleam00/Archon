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
    },
    {
      command: 'home',
      subcommand: 'backups',
      spec: 'home backups --from <dir>',
      description:
        'List the backups in <dir>: when, by which install and version, and what each holds',
    },
    {
      command: 'home',
      subcommand: 'restore',
      spec: 'home restore --backup <path>',
      description:
        'Put a backup back, with the server and every waker stopped; what it replaces is kept under restores/',
    },
  ],
};

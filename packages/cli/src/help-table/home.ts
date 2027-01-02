import { operationEntry } from './options';
import type { HelpGroup } from './types';

export const homeHelp: HelpGroup = {
  entries: [
    {
      kind: 'command',
      command: 'home',
      subcommand: 'status',
      spec: 'home status [--json]',
      description: 'Show what the home holds per project and what the next retention pass frees',
      prints:
        'the sizes per project and what the next retention pass frees;\nwith --json, the same report as one JSON document',
    },
    operationEntry(
      'backupCreate',
      'Back up the database and the operator files to a new directory under <dir>, while the install runs'
    ),
    operationEntry(
      'backupList',
      'List the backups in <dir>: when, by which install and version, and what each holds'
    ),
    operationEntry(
      'backupRestore',
      'Put a backup back, with the server and every waker stopped; what it replaces is kept under restores/'
    ),
    operationEntry(
      'backupCompact',
      'Shrink the SQLite database file, with the server and every waker stopped'
    ),
    operationEntry(
      'installHealth',
      'Check the health of the install without the folder you are in, as a remote agent reads it; archon doctor also checks that folder'
    ),
    operationEntry(
      'databaseRecreateTables',
      'Recreate the engine tables a PostgreSQL database has lost, empty; their rows come back only from a backup'
    ),
    {
      kind: 'command',
      command: 'home',
      subcommand: 'backup-schedule',
      spec: 'home backup-schedule install|remove|status [--json]',
      description:
        'Manage the OS timer that backs up the install to a directory and keeps its newest backups there',
      prints:
        'what it did, or for status the job, its settings, its last run and a start the\nscheduler refused;\nwith --json, { ok, action, ... } with the same facts',
      deletes:
        "with remove, the timer and its last-result record, never a backup. Each timed run, once\nits own backup checked, deletes this schedule's backups beyond --keep",
      scopedFlags: [
        { spec: 'install --to <dir>', description: 'Where it backs up to (absolute)' },
        {
          spec: 'install --keep <n>',
          description:
            'How many of its own backups it keeps there (at least 1); it never removes another backup',
        },
        {
          spec: 'install --interval <seconds>',
          description: 'Timer interval (positive integer, default: 86400)',
        },
        {
          spec: 'install --inside-home',
          description: 'Allow <dir> inside the home, which deleting the home would delete too',
        },
      ],
    },
  ],
};

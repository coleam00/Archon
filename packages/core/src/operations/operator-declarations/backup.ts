/** The `backup` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

export const backupDeclarations = declareOperations({
  backupCreate: {
    resource: 'backup',
    action: 'create',
    // A backup copies the install's secrets; a list reads any directory on the server's machine.
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      command: ['home', 'backup'],
      input: {
        to: {
          kind: 'string',
          required: true,
          value: '<dir>',
          description: 'The absolute directory the new backup directory is made in',
        },
        insideHome: {
          kind: 'boolean',
          description: 'Allow <dir> inside the home, which deleting the home would delete too',
        },
      },
    },
    http: {
      method: 'post',
      summary: "Back up the install's database and operator files to a directory",
      failure: 'Failed to back up the install',
    },
  },
  backupList: {
    resource: 'backup',
    action: 'list',
    permission: 'admin',
    readOnly: true,
    cli: {
      command: ['home', 'backups'],
      input: {
        from: {
          kind: 'string',
          required: true,
          value: '<dir>',
          description: 'The absolute directory whose backups to list',
        },
      },
    },
    http: {
      method: 'get',
      summary: 'List the backups of the install in a directory',
      failure: 'Failed to list the backups',
    },
  },
  backupRestore: {
    resource: 'backup',
    action: 'restore',
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      takesAs: true,
      command: ['home', 'restore'],
      input: {
        backup: {
          kind: 'string',
          required: true,
          value: '<path>',
          description: 'The absolute path of a backup `archon home backups` lists',
        },
      },
    },
    // A server holds the store open, so over HTTP restore always refuses and names the server.
    // The route exists so an HTTP caller gets that typed refusal, not a missing route.
    http: {
      method: 'post',
      summary: 'Restore the install from a backup (refused while a server holds the store)',
      failure: 'Failed to restore the install',
    },
  },
  backupCompact: {
    resource: 'backup',
    action: 'compact',
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: { takesAs: true, command: ['home', 'compact'], input: {} },
    // A server holds the store open, so over HTTP compact always refuses and names the server.
    // The route exists so an HTTP caller gets that typed refusal, not a missing route.
    http: {
      method: 'post',
      summary: 'Compact the SQLite store (refused while a server holds the store)',
      failure: 'Failed to compact the store',
    },
  },
});

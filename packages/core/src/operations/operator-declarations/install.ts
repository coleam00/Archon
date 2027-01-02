/** The `install` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

export const installDeclarations = declareOperations({
  // For an admin: the rows name paths in the home, projects and stored credentials and carry what
  // providers answered, and the checks refresh expired logins and start provider programs.
  installHealth: {
    resource: 'install',
    action: 'health',
    permission: 'admin',
    readOnly: true,
    cli: { command: ['home', 'doctor'], input: {} },
    http: {
      method: 'get',
      summary:
        'Whether this install is healthy, and its version: checks of provider logins, stored credentials, the database, holds and adapters. Each check has a status and a message that says what to do. A check that needs a folder or shell of the caller answers not_checked, which is not a pass, and no project is checked. It starts no run, and like a run it refreshes a stored login that has expired. It can take up to a minute',
      failure: 'Failed to check the health of the install',
    },
  },
});

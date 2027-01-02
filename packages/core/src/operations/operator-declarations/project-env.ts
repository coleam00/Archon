/** The `projectEnv` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

const PROJECT = {
  kind: 'string',
  required: true,
  value: '<id|name|key>',
  description: 'The project, by id, name or key',
} as const;

export const projectEnvDeclarations = declareOperations({
  projectEnvSet: {
    resource: 'projectEnv',
    action: 'set',
    // A variable has no starter: every run in the project reads it.
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      command: ['project', 'env', 'set'],
      word: 'name',
      input: {
        project: PROJECT,
        name: {
          kind: 'string',
          required: true,
          value: '<name>',
          description:
            'The name of the variable: letters, digits and underscores, not starting with a digit',
        },
        value: { kind: 'secret', required: true, description: 'The value of the variable' },
      },
    },
    http: {
      method: 'post',
      summary: 'Set an environment variable of a project for its runs, or replace its value',
      failure: 'Failed to set the project variable',
    },
  },
  projectEnvList: {
    resource: 'projectEnv',
    action: 'list',
    permission: 'anyone',
    readOnly: true,
    cli: { command: ['project', 'env', 'list'], input: { project: PROJECT } },
    http: {
      method: 'get',
      summary: 'List the environment variables of a project by name, never their values',
      failure: 'Failed to list the project variables',
    },
  },
  projectEnvUnset: {
    resource: 'projectEnv',
    action: 'unset',
    permission: 'admin',
    readOnly: false,
    deletes: 'The variable and its value, which Archon cannot show or restore.',
    cli: {
      command: ['project', 'env', 'unset'],
      word: 'name',
      input: {
        project: PROJECT,
        name: {
          kind: 'string',
          required: true,
          value: '<name>',
          description: 'The name of the variable, as the list shows it',
        },
      },
    },
    http: {
      method: 'post',
      summary: 'Remove an environment variable of a project',
      failure: 'Failed to remove the project variable',
    },
  },
});

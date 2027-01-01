/** The `capacity` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

export const capacityDeclarations = declareOperations({
  capacityList: {
    resource: 'capacity',
    action: 'list',
    permission: 'anyone',
    readOnly: true,
    cli: {
      input: {
        resource: {
          kind: 'string',
          value: '<name>',
        },
      },
    },
    http: {
      method: 'get',
      summary:
        "List each resource's limit, where it comes from, its holders, the paused runs waiting for it and its queue, and every provider attempt that holds capacity, with its id and owner",
      failure: 'Failed to list capacity',
    },
  },
  capacitySet: {
    resource: 'capacity',
    action: 'set',
    // An install-wide number reaches every user's runs.
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      input: {
        resource: {
          kind: 'string',
          required: true,
          value: '<name>',
        },
        limit: {
          kind: 'integer',
          required: true,
          value: '<n>',
        },
      },
    },
    http: {
      method: 'post',
      summary: 'Set how many runs a resource admits at once, and admit the starts that now fit',
      failure: 'Failed to set capacity',
    },
  },
  capacityRelease: {
    resource: 'capacity',
    action: 'release',
    // A holder has no starter, and freeing one admits other users' attempts.
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      input: {
        attempt: {
          kind: 'string',
          required: true,
          value: '<attempt-id>',
        },
      },
    },
    http: {
      method: 'post',
      summary:
        "Release a provider attempt's capacity held by a process this host cannot prove gone",
      failure: 'Failed to release the provider attempt',
    },
  },
});

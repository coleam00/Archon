/** The `nodeSession` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

export const nodeSessionDeclarations = declareOperations({
  nodeSessionReset: {
    resource: 'nodeSession',
    action: 'reset',
    permission: 'conversationAccess',
    readOnly: false,
    deletes: 'The saved sessions: those nodes start without their earlier context.',
    cli: {
      command: ['workflow', 'reset-sessions'],
      input: {
        workflow: {
          kind: 'string',
          value: '<name>',
          required: true,
        },
        scope: {
          kind: 'string',
          value: '<key>',
        },
        allScopes: {
          kind: 'boolean',
        },
        node: {
          kind: 'string',
          value: '<id>',
        },
      },
    },
    http: {
      method: 'post',
      summary:
        "Delete a workflow's persisted per-node provider sessions in one scope, or in every scope",
      failure: 'Failed to reset workflow node sessions',
    },
  },
});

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
          description: 'The workflow whose persisted per-node sessions to delete',
          required: true,
        },
        scope: {
          kind: 'string',
          value: '<key>',
          description:
            'The one scope to delete them in: a conversation id, or item:<item-id> for a\ncontext: same node',
        },
        allScopes: {
          kind: 'boolean',
          description: 'In place of --scope: delete them in every scope',
        },
        node: {
          kind: 'string',
          value: '<id>',
          description: 'Only the sessions of this node',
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

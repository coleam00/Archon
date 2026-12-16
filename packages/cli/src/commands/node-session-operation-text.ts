/**
 * How `workflow reset-sessions` reads as CLI text: how many saved sessions it deleted, and
 * where. The command itself is the operator table's (`./operator-operations`).
 */
import type { nodeSessionOperationEntries } from '@archon/core/operations/node-session-operations';
import type { OperationText } from './operator-operations';

type NodeSessionEntries = typeof nodeSessionOperationEntries;

export const NODE_SESSION_OPERATION_TEXT: {
  [Name in keyof NodeSessionEntries]: OperationText<NodeSessionEntries[Name]>;
} = {
  nodeSessionReset: {
    text: async ({ workflow, scope, node, deleted }) => {
      const where = `${node === null ? '' : ` for node '${node}'`}${scope === null ? ' across all scopes' : ` in scope '${scope}'`}`;
      return deleted === 0
        ? `No persisted sessions matched for workflow '${workflow}'${where}.`
        : `Deleted ${String(deleted)} persisted session(s) for workflow '${workflow}'${where}.`;
    },
  },
};

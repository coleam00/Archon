// @archon-test-isolated
/** The operator operations through the CLI's dispatch, typed as a person or script types them. */
import { expect, spyOn, test } from 'bun:test';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  runOperatorConformance,
  type ConformanceHost,
} from '@archon/core/operations/operation.conformance';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import { operatorCliOperations } from '../routes/operator-operations';
import { cliSurface } from '../test-support/operation-surface';
import { OPERATOR_TEXT, type OperationTexts } from './operator-operations';

const track = trackTempRoots();

/** `runGet` runs whole below, with the text the CLI gives it, so the one here is never read. */
const TEXTS: OperationTexts<typeof operatorOperations> = {
  ...OPERATOR_TEXT,
  runGet: {
    text: async () => {
      throw new Error('runGet runs through the CLI, with its own text');
    },
  },
};

function operatorCaller(host: ConformanceHost): void {
  test('cancel acts as the operator without needing a user lookup', async () => {
    const { id } = await host.store.createWorkflowRun({
      workflow_name: 'build',
      user_message: '',
      codebase_id: host.codebaseId,
    });
    const lookup = spyOn(host.users, 'getUserById');
    lookup.mockRejectedValue(new Error('synthetic lookup unavailable'));
    try {
      expect(await host.call('runCancel', { run: id })).toMatchObject({ ok: true });
      expect(lookup).not.toHaveBeenCalled();
      expect((await host.store.getWorkflowRun(id))?.status).toBe('cancelled');
    } finally {
      lookup.mockRestore();
    }
  });
}

runOperatorConformance(
  'the CLI',
  ({ home, deps, store }) =>
    cliSurface(operatorOperations, TEXTS, { ...deps, store }, home, track, {
      // `workflow get` rewrites its input (a short id) and keeps its read, so it runs whole.
      runGet: operatorCliOperations.run,
    }),
  [operatorCaller],
  { namesOperator: true }
);

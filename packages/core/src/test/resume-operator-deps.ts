/**
 * Operator deps over which a chat dispatch test resumes a run through `runResume`. Import it
 * after `orchestrator-agent-harness`, so the operations it loads read the harness's mocks.
 */
import { mock } from 'bun:test';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import * as users from '../db/users';
import type { OperatorDeps } from '../operations/operator-operations';
import {
  createWorkflowOperations,
  type WorkflowOperationsDeps,
} from '../operations/workflow-operations';
import { depsWith, operatorDepsWith } from './operator-deps';

/**
 * Deps that resume `run` with the real permission and state check (`resumeWorkflow`, reading
 * roles from `db/users`, which a test may spy on), and a `continueRun` that admits unless the
 * test says otherwise.
 */
export function resumeOperatorDeps(run: WorkflowRun) {
  const continueRun = mock<OperatorDeps['continueRun']>(async () => ({ ok: true }));
  const getWorkflowRun = async (id: string) => (id === run.id ? run : null);
  const operations = createWorkflowOperations(
    depsWith<WorkflowOperationsDeps>(
      {
        getUserRole: async userId => (await users.getUserById(userId))?.role,
        store: depsWith<WorkflowOperationsDeps['store']>(
          { getWorkflowRun },
          'workflow store method'
        ),
      },
      'workflow operations dep'
    )
  );
  const runTargets = depsWith<OperatorDeps['runTargets']>(
    {
      store: depsWith<OperatorDeps['runTargets']['store']>({ getWorkflowRun }, 'run store method'),
    },
    'run target dep'
  );
  return { deps: operatorDepsWith({ runTargets, operations, continueRun }), continueRun };
}

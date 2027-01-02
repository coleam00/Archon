import { tmpdir } from 'node:os';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { RunContinuation } from '@archon/core/operations/run-resume-refusal';
import type { RerunRequest } from '@archon/workflows/schemas/run-rerun';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { ownResumedRun } from '../commands/workflow-resume-owner';
import { makeContinuationRun } from './workflow-continuation-fixture';

/**
 * Resume `overrides`' run, which records no project, no container and, unless it says otherwise, no
 * conversation, in this process. The resume reads this row; every later read of a run is the
 * host's own.
 */
export function resumeOwned(
  host: WorkflowHost,
  overrides: Partial<WorkflowRun>,
  answer?: (outcome: RunContinuation) => void,
  rerun?: RerunRequest
): Promise<void> {
  const run = makeContinuationRun({
    working_path: tmpdir(),
    conversation_id: null,
    codebase_id: null,
    status: 'failed',
    ...overrides,
  });
  const { store } = host.deps;
  const read = store.getWorkflowRun;
  store.getWorkflowRun = async id => {
    store.getWorkflowRun = read;
    return run.id === id ? run : read(id);
  };
  return ownResumedRun(host, run, answer, rerun);
}

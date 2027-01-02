/**
 * The merged cleanup timer's job (`archon isolation cleanup schedule run`): what the OS timer
 * runs, the operation that `archon isolation cleanup --merged` runs, as the operator. That
 * command exits 0 once it has run, with the failures in its output, which here goes to a log
 * nobody reads. So the job records how its run ended for `status`, and exits 1 on any failure.
 */
import type {
  CleanupMergedResult,
  MergedCleanupProject,
} from '@archon/core/operations/isolation-operations';
import type { IsolationCleanupResult } from '@archon/core/operations/schedule-result-record';
import { cliActor } from '../utils/calling-node';
import { OPERATOR_CALLER } from '../utils/cli-caller';
import type { PlainExit } from '../utils/exit-codes';
import { writeStdout } from '../utils/stdout';
import { cleanupMergedText, projectName } from './isolation-operation-text';
import { isolationCleanupScheduleConfig } from './isolation-schedule';
import { invokeCliOperation } from './operator-operations';
import { endScheduledRun } from './schedule-result';

/** What failed in one project's cleanup. */
function failuresOf(project: MergedCleanupProject): IsolationCleanupResult['failures'] {
  if (project.kind === 'failed') return [{ project: projectName(project), error: project.error }];
  // A project whose checkout is gone is not checked: the job never releases its records.
  if (project.kind !== 'swept') return [];
  return project.result.errors.map(({ branchName, error }) => ({
    project: projectName(project),
    branch: branchName,
    error,
  }));
}

async function cleanUp(forgeTrustedEnv: NodeJS.ProcessEnv): Promise<CleanupMergedResult> {
  const outcome = await invokeCliOperation(
    'isolationCleanupMerged',
    {},
    cliActor(undefined, OPERATOR_CALLER),
    'cli',
    forgeTrustedEnv
  );
  if (!outcome.ok) throw new Error(outcome.refusal.message);
  return outcome.result;
}

export async function runIsolationCleanupJob(
  forgeTrustedEnv: NodeJS.ProcessEnv
): Promise<PlainExit> {
  const at = new Date().toISOString();
  let result: Omit<IsolationCleanupResult, 'key'>;
  try {
    const cleaned = await cleanUp(forgeTrustedEnv);
    await writeStdout(`${cleanupMergedText(cleaned)}\n`);
    const { totals, projects } = cleaned;
    result = { at, ok: totals.failed === 0, totals, failures: projects.flatMap(failuresOf) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    result = { at, ok: false, error: message, failures: [] };
  }
  return endScheduledRun(isolationCleanupScheduleConfig(), result);
}

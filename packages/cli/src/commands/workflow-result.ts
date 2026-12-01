/**
 * `archon workflow result <run-id> --project-of <run-id>`: one run's returned result and
 * outcome, read in the project of the run `--project-of` names. The host command behind
 * the `archon:script` `runResult()` export, which always names its own run, so a script
 * that changes directory still reads only its own project's runs. `workflow get` reads a
 * run of any project by full id, so it is not that read.
 */
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { projectRefForRun } from '@archon/workflows/attention-queue';
import { runResultOf } from '@archon/workflows/run-result-document';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { writeJsonLine, writeStderr } from '../utils/stdout';
import { assertInheritedWorkflowCodebase } from './workflow-shared';

export const WORKFLOW_RESULT_USAGE =
  'Usage: archon workflow result <run-id> --project-of <run-id> [--json]';

type Refusal = 'not_found' | 'no_project' | 'other_project';

const REFUSALS: Record<Refusal, string> = {
  not_found: 'no run has this id',
  no_project: 'the run --project-of names belongs to no project',
  other_project: 'the run is not in the project of the run --project-of names',
};

/** `runId` is the run read; `about` is the id the refusal is about, which may be `--project-of`'s. */
async function refuse(
  json: boolean | undefined,
  runId: string,
  error: Refusal,
  about = runId
): Promise<number> {
  if (json) await writeJsonLine({ ok: false, runId, error });
  else await writeStderr(`Error: ${about}: ${REFUSALS[error]}\n`);
  return 1;
}

async function projectKeyOf(host: WorkflowHost, run: WorkflowRun): Promise<string | null> {
  const codebase = run.codebase_id ? await host.deps.store.getCodebase(run.codebase_id) : null;
  return projectRefForRun(run, codebase)?.key ?? null;
}

export async function workflowResultCommand(
  host: WorkflowHost,
  runId: string,
  projectOf: string,
  json: boolean | undefined
): Promise<number> {
  const { store } = host.deps;
  // Full ids only: a prefix would resolve in the directory's project, not the run's.
  const caller = await store.getWorkflowRun(projectOf);
  if (!caller) return refuse(json, runId, 'not_found', projectOf);
  const project = await projectKeyOf(host, caller);
  if (project === null) return refuse(json, runId, 'no_project', projectOf);
  const run = await store.getWorkflowRun(runId);
  if (!run) return refuse(json, runId, 'not_found');
  // A selected chat project (`--chat-project-id`) holds both runs, as it holds `workflow get`.
  await assertInheritedWorkflowCodebase(host, caller.codebase_id);
  await assertInheritedWorkflowCodebase(host, run.codebase_id);
  // Nothing about a run of another project is printed, not even its status.
  if ((await projectKeyOf(host, run)) !== project) return refuse(json, runId, 'other_project');
  // A tolerant read turns a malformed record into an empty one, which would read as no result.
  const events = await store.listEventsForRuns([run.id], ['workflow_completed'], { strict: true });
  const read = runResultOf(run, events.get(run.id) ?? []);
  if (json) {
    await writeJsonLine(read);
    return 0;
  }
  console.log(`${read.workflow} ${read.id}: ${read.status}, outcome ${read.outcome ?? 'none'}`);
  console.log(
    read.result.kind === 'result'
      ? JSON.stringify(read.result.value, null, 2)
      : `No result: ${read.result.reason}`
  );
  return 0;
}

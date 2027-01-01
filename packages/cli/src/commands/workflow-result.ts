/**
 * `archon workflow result <run-id> --project-of <run-id>`: one run's returned result and
 * outcome, read in the project of the run `--project-of` names. The host command behind
 * the `archon:script` `runResult()` export, which always names its own run, so a script
 * that changes directory still reads only its own project's runs. `workflow get` reads a
 * run of any project by full id, so it is not that read.
 */
import type { CliReaders } from '../utils/command-host';
import { projectRefForRun } from '@archon/workflows/project-ref';
import { runResultOf } from '@archon/workflows/run-result-document';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { writeJsonLine } from '../utils/stdout';
import { type CommandRefused, type RefusalCode, refused } from '../utils/print-refusal';
import { assertInheritedWorkflowCodebase } from './workflow-shared';
import type { PlainExit } from '../utils/exit-codes';

async function projectKeyOf(host: CliReaders, run: WorkflowRun): Promise<string | null> {
  const codebase = run.codebase_id ? await host.deps.store.getCodebase(run.codebase_id) : null;
  return projectRefForRun(run, codebase)?.key ?? null;
}

export async function workflowResultCommand(
  host: CliReaders,
  runId: string,
  projectOf: string,
  json: boolean | undefined
): Promise<PlainExit> {
  const { store } = host.deps;
  // Full ids only: a prefix would resolve in the directory's project, not the run's.
  const caller = await store.getWorkflowRun(projectOf);
  const refuse = (code: RefusalCode<'workflow result'>, message: string): CommandRefused =>
    refused('workflow result', { code, message }, { beside: { runId } });
  if (!caller) throw refuse('unknown_run', `${projectOf}: no run has this id`);
  const project = await projectKeyOf(host, caller);
  if (project === null)
    throw refuse('no_project', `${projectOf}: the run --project-of names belongs to no project`);
  const run = await store.getWorkflowRun(runId);
  if (!run) throw refuse('unknown_run', `${runId}: no run has this id`);
  // A selected chat project (`--chat-project-id`) holds both runs, as it holds `workflow artifacts`.
  await assertInheritedWorkflowCodebase(host, caller.codebase_id);
  await assertInheritedWorkflowCodebase(host, run.codebase_id);
  // Nothing about a run of another project is printed, not even its status.
  if ((await projectKeyOf(host, run)) !== project)
    throw refuse(
      'other_project',
      `${runId}: the run is not in the project of the run --project-of names`
    );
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

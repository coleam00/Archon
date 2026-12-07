/**
 * The checks of run-ended bindings against the workflows they name: one binding before a
 * run starts, every trigger file for `archon trigger check`, and the preflight a store runs.
 */
import { existsSync } from 'node:fs';
import { observesItem } from '@archon/workflows/schemas/item-role';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { declaredOutcome } from '@archon/workflows/completed-outcome';
import { discoverBindingWorkflows, type BindingDefinitionsDeps } from './definition-source';
import { selectStartedWorkflows, startedWorkflowInputProblems } from './binding-workflow';
import { declaredInputNames } from './declared-inputs';
import {
  bindingProjectKey,
  runEndedBindingProblems,
  type RunEndedStartsDependencies,
} from './run-ended';
import { readRunEndedBindings, type RunEndedBinding } from './trigger-files';
/**
 * Every problem with a run-ended binding, read against the workflows of the project it
 * launches in: the ended workflow exists and declares the outcome and every input the
 * binding reads, and the started workflow exists and accepts its inputs as a start would:
 * `launch.inputs` and the mapped names, none undeclared and no required one missing. With
 * `checkout: "ended-run"`, neither workflow may be pinned in place. The check a run gets
 * before it starts; `runEndedTriggerCheck` reports it with the rest. `startsStep` says whether
 * the started workflow, as resolved, is a step of its item (`observesItem`), as the static
 * readers count a start; one that does not resolve is a problem and counted as a step.
 */
export async function runEndedBindingCheck(
  { binding, runEnded }: RunEndedBinding,
  deps: BindingDefinitionsDeps,
  /** The run starting now whose end or asks may fire the binding; see `discoverBindingWorkflows`. */
  launchRun?: Pick<WorkflowRun, 'metadata'>
): Promise<{ problems: string[]; startsStep: boolean }> {
  const read = await discoverBindingWorkflows(binding.launch, deps, launchRun);
  if ('refused' in read) return { problems: [read.refused], startsStep: true };
  const { discovered } = read;
  const workflows = discovered.workflows.map(found => found.workflow);
  const problems: string[] = [];
  // A completion matches the ended run's own name exactly, so this does too.
  const ended = workflows.find(workflow => workflow.name === runEnded.workflowName);
  const outcome = ended ? declaredOutcome(ended) : undefined;
  if (!ended) problems.push(`workflow '${runEnded.workflowName}' is not in this project`);
  else if (!outcome)
    problems.push(`workflow '${runEnded.workflowName}' declares no returns.outcome`);
  else
    problems.push(
      ...runEndedBindingProblems(runEnded, {
        outcomeForm: outcome.form,
        declaredInputs: declaredInputNames(ended),
      })
    );
  // A folder project leaves no worktree either; that is known only when a start is
  // prepared, which refuses it then, naming it.
  if (runEnded.checkout !== undefined && ended?.worktree?.enabled === false)
    problems.push(
      `workflow '${ended.name}' runs in place (worktree.enabled: false), so it leaves no checkout for checkout: ended-run`
    );
  const all = selectStartedWorkflows(binding, discovered);
  const [started] = all;
  for (const each of all) {
    if (
      runEnded.checkout !== undefined &&
      'workflow' in each &&
      each.workflow.worktree?.enabled === false
    )
      problems.push(
        `workflow '${each.workflow.name}' runs in place (worktree.enabled: false), so it cannot take the ended run's checkout`
      );
    problems.push(
      ...startedWorkflowInputProblems(each, binding.launch.inputs, {
        mapped: Object.keys(runEnded.inputs ?? {}),
      })
    );
  }
  return { problems, startsStep: !('workflow' in started && observesItem(started.workflow)) };
}

/**
 * What `trigger check` prints, one problems list per binding in input order: the check a
 * run gets before it starts, plus what a run is not refused for. A missing `launch.cwd`
 * (the binding is skipped and never starts), a binding that starts the workflow that
 * ended it (a loop), and two files that start the same stage for the same end.
 */
export async function runEndedTriggerCheck(
  bindings: readonly RunEndedBinding[],
  deps: BindingDefinitionsDeps & Pick<RunEndedStartsDependencies, 'projectKeyOf'>
): Promise<string[][]> {
  const problems: string[][] = [];
  const stages = new Map<string, number[]>();
  for (const [index, candidate] of bindings.entries()) {
    const { binding, runEnded } = candidate;
    if (!existsSync(binding.launch.cwd)) {
      problems.push([
        `binding.launch.cwd '${binding.launch.cwd}' does not exist, so this binding never starts; fix the path or remove the file`,
      ]);
      continue;
    }
    // Starts match an item by project, so two checkouts of one project start the stage
    // twice; a path not registered yet is a project of its own.
    const project = (await bindingProjectKey(candidate, deps)) ?? binding.launch.cwd;
    // A linked binding starts the stage on other items, so it never collides with a
    // same-item one, nor with a linked one of another kind or end. Which items it names
    // does not part two files: both start the stage over the same link.
    const link = runEnded.linked;
    const stage = JSON.stringify([
      project,
      runEnded.workflowName,
      runEnded.outcome,
      binding.launch.workflowName,
      link ? { kind: link.kind, holder: link.holder } : null,
    ]);
    stages.set(stage, [...(stages.get(stage) ?? []), index]);
    const found = (await runEndedBindingCheck(candidate, deps)).problems;
    if (!runEnded.linked && binding.launch.workflowName === runEnded.workflowName)
      found.push(
        `binding starts '${runEnded.workflowName}', the workflow whose end fires it: each run that completes with '${runEnded.outcome}' starts another on the same item`
      );
    problems.push(found);
  }
  for (const group of stages.values()) {
    if (group.length < 2) continue;
    for (const index of group) {
      const others = group.filter(other => other !== index).map(other => bindings[other].file);
      problems[index].push(
        `binds the same outcome to the same stage as ${others.join(', ')}: the stage starts once per file on the item`
      );
    }
  }
  return problems;
}

/**
 * The check a run on an item gets before it starts: every run-ended binding its end
 * could fire, in its project, is checked in full, so a binding that names a missing
 * stage or an undeclared input is refused before the run does any work.
 */
export function createRunEndedPreflight(
  dependencies: Omit<RunEndedStartsDependencies, 'now' | 'endedCheckout' | 'listItemAsks'> &
    BindingDefinitionsDeps
): (run: WorkflowRun) => Promise<void> {
  return async run => {
    if (!run.item_id) return;
    const candidates = (await readRunEndedBindings(dependencies.triggersDirectory())).filter(
      candidate => candidate.runEnded.workflowName === run.workflow_name
    );
    if (candidates.length === 0) return;
    const item = await dependencies.getItem(run.item_id);
    if (!item) throw new Error(`Run '${run.id}' names item '${run.item_id}', which is missing`);
    for (const candidate of candidates) {
      if ((await bindingProjectKey(candidate, dependencies)) !== item.projectKey) continue;
      // Checked against the definitions this run executes.
      const { problems } = await runEndedBindingCheck(candidate, dependencies, run);
      if (problems.length > 0)
        throw new Error(`Trigger file ${candidate.file}: ${problems.join('; ')}`);
    }
  };
}

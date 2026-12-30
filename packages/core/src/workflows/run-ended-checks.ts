/**
 * The checks of run-ended bindings against the workflows they name: one binding, for
 * `archon pack graph`, and every trigger file, for `archon trigger check`.
 */
import { existsSync } from 'node:fs';
import { observesItem } from '@archon/workflows/schemas/item-role';
import { declaredOutcome } from '@archon/workflows/completed-outcome';
import { selfStartRefusal } from '@archon/workflows/pack-binding-rule';
import {
  discoverBindingWorkflows,
  type BindingCheck,
  type BindingDefinitionsDeps,
} from './definition-source';
import { selectStartedWorkflow, startedWorkflowInputProblems } from './binding-workflow';
import { declaredInputNames } from './declared-inputs';
import {
  bindingProjectKey,
  runEndedBindingProblems,
  type RunEndedStartsDependencies,
} from './run-ended';
import type { RunEndedBinding } from './trigger-files';

/**
 * Every problem with a run-ended binding, read against the workflows of the project it
 * launches in: the ended workflow exists and declares the outcome and every input the
 * binding reads, and the started workflow exists and accepts its inputs as a start would:
 * `launch.inputs` and the mapped names, none undeclared and no required one missing. With
 * `checkout: "ended-run"`, neither workflow may be pinned in place. `runEndedTriggerCheck`
 * reports it with the rest. `startsStep` says whether the started workflow, as resolved, is
 * a step of its item (`observesItem`), as the static readers count a start; one that does
 * not resolve is a problem and counted as a step.
 */
export async function runEndedBindingCheck(
  { binding, runEnded }: RunEndedBinding,
  deps: BindingDefinitionsDeps
): Promise<BindingCheck & { startsStep: boolean }> {
  const read = await discoverBindingWorkflows(binding, deps);
  if ('refused' in read) return { ...read.refused, startsStep: true };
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
  const started = selectStartedWorkflow(binding.launch, discovered);
  if (
    runEnded.checkout !== undefined &&
    'workflow' in started &&
    started.workflow.worktree?.enabled === false
  )
    problems.push(
      `workflow '${started.workflow.name}' runs in place (worktree.enabled: false), so it cannot take the ended run's checkout`
    );
  problems.push(
    ...startedWorkflowInputProblems(started, binding.launch.inputs, {
      mapped: Object.keys(runEnded.inputs ?? {}),
    })
  );
  return { problems, startsStep: !('workflow' in started && observesItem(started.workflow)) };
}

/**
 * What `trigger check` prints, one check per binding in input order: the binding
 * check, plus what no start is refused for. A missing `launch.cwd`
 * (the binding is skipped and never starts), a binding that starts the workflow that
 * ended it (a loop), and two files that start the same stage for the same end.
 */
export async function runEndedTriggerCheck(
  bindings: readonly RunEndedBinding[],
  deps: BindingDefinitionsDeps & Pick<RunEndedStartsDependencies, 'projectKeyOf'>
): Promise<BindingCheck[]> {
  const checks: BindingCheck[] = [];
  const stages = new Map<string, number[]>();
  for (const [index, candidate] of bindings.entries()) {
    const { binding, runEnded } = candidate;
    if (!existsSync(binding.launch.cwd)) {
      checks.push({
        problems: [
          `binding.launch.cwd '${binding.launch.cwd}' does not exist, so this binding never starts; fix the path or remove the file`,
        ],
      });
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
    const found = await runEndedBindingCheck(candidate, deps);
    const self = selfStartRefusal(runEnded.workflowName, binding.launch.workflowName, {
      kind: 'run_ended',
      outcome: runEnded.outcome,
      linked: runEnded.linked !== undefined,
    });
    if (self !== undefined) found.problems.push(self);
    checks.push(found);
  }
  for (const group of stages.values()) {
    if (group.length < 2) continue;
    for (const index of group) {
      const others = group.filter(other => other !== index).map(other => bindings[other].file);
      checks[index].problems.push(
        `binds the same outcome to the same stage as ${others.join(', ')}: the stage starts once per file on the item`
      );
    }
  }
  return checks;
}

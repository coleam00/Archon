/**
 * `archon trigger check` for run-failed bindings: each one read against the workflows of the
 * project it launches in, as `runEndedTriggerCheck` reads a run-ended binding.
 */
import { existsSync } from 'node:fs';
import { selfStartRefusal } from '@archon/workflows/pack-binding-rule';
import {
  discoverBindingWorkflows,
  type BindingCheck,
  type BindingDefinitionsDeps,
} from './definition-source';
import { selectStartedWorkflow, startedWorkflowInputProblems } from './binding-workflow';
import { declaredInputNames } from './declared-inputs';
import { bindingProjectKey, type RunEndedStartsDependencies } from './run-ended';
import type { RunFailedBinding } from './trigger-files';

/**
 * Every problem with a run-failed binding: the failed workflow exists and declares every input
 * the binding reads from it, the started workflow exists and accepts its inputs as a start
 * would, and with `checkout: "ended-run"` neither runs in place. A missing `launch.cwd`, a
 * binding that starts the workflow whose failure fires it (each failure starts another), and
 * two files that start the same stage for the same failure are problems too.
 */
export async function runFailedTriggerCheck(
  bindings: readonly RunFailedBinding[],
  deps: BindingDefinitionsDeps & Pick<RunEndedStartsDependencies, 'projectKeyOf'>
): Promise<BindingCheck[]> {
  const checks: BindingCheck[] = [];
  const stages = new Map<string, number[]>();
  for (const [index, candidate] of bindings.entries()) {
    const { binding, runFailed } = candidate;
    if (!existsSync(binding.launch.cwd)) {
      checks.push({
        problems: [
          `binding.launch.cwd '${binding.launch.cwd}' does not exist, so this binding never starts; fix the path or remove the file`,
        ],
      });
      continue;
    }
    const project = (await bindingProjectKey(candidate, deps)) ?? binding.launch.cwd;
    const stage = JSON.stringify([project, runFailed.workflowName, binding.launch.workflowName]);
    stages.set(stage, [...(stages.get(stage) ?? []), index]);
    checks.push(await runFailedBindingCheck(candidate, deps));
  }
  for (const group of stages.values()) {
    if (group.length < 2) continue;
    for (const index of group) {
      const others = group.filter(other => other !== index).map(other => bindings[other].file);
      checks[index].problems.push(
        `binds the same failure to the same stage as ${others.join(', ')}: the stage starts once per file on the item`
      );
    }
  }
  return checks;
}

async function runFailedBindingCheck(
  { binding, runFailed }: RunFailedBinding,
  deps: BindingDefinitionsDeps
): Promise<BindingCheck> {
  const read = await discoverBindingWorkflows(binding, deps);
  if ('refused' in read) return read.refused;
  const { discovered } = read;
  const failed = discovered.workflows
    .map(found => found.workflow)
    .find(workflow => workflow.name === runFailed.workflowName);
  const started = selectStartedWorkflow(binding.launch, discovered);
  const problems = failed
    ? failedWorkflowProblems(runFailed, failed)
    : [`workflow '${runFailed.workflowName}' is not in this project`];
  if (
    runFailed.checkout !== undefined &&
    'workflow' in started &&
    started.workflow.worktree?.enabled === false
  )
    problems.push(
      `workflow '${started.workflow.name}' runs in place (worktree.enabled: false), so it cannot take the failed run's checkout`
    );
  problems.push(
    ...startedWorkflowInputProblems(started, binding.launch.inputs, {
      mapped: Object.keys(runFailed.inputs ?? {}),
    })
  );
  const self = selfStartRefusal(runFailed.workflowName, binding.launch.workflowName, {
    kind: 'run_failed',
  });
  if (self !== undefined) problems.push(self);
  return { problems };
}

/** What the failed workflow must declare for the binding: every input it reads, and a checkout. */
function failedWorkflowProblems(
  runFailed: RunFailedBinding['runFailed'],
  failed: Parameters<typeof declaredInputNames>[0] & {
    name: string;
    worktree?: { enabled?: boolean };
  }
): string[] {
  const declared = declaredInputNames(failed);
  const problems = Object.entries(runFailed.inputs ?? {}).flatMap(([target, source]) =>
    'input' in source && !declared.includes(source.input)
      ? [`Input '${target}': workflow '${failed.name}' declares no input '${source.input}'`]
      : []
  );
  if (runFailed.checkout !== undefined && failed.worktree?.enabled === false)
    problems.push(
      `workflow '${failed.name}' runs in place (worktree.enabled: false), so it leaves no checkout for checkout: ended-run`
    );
  return problems;
}

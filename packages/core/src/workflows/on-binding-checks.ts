/**
 * The checks of trigger files with `on` against the workflows they name, for every kind of
 * rule: one file (`onBindingCheck`), for `archon pack graph` and the `stops` report, and all of
 * them together (`triggerChecks`), for `archon trigger check` and `archon pack bindings`. What a
 * kind asks of its own is named in one switch per question; the rest is the same for all.
 */
import { stageAskOptions } from '@archon/workflows/schemas/ask-option';
import { observesItem } from '@archon/workflows/schemas/item-role';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { declaredOutcome } from '@archon/workflows/completed-outcome';
import { selfStartRefusal } from '@archon/workflows/pack-binding-rule';
import { declaredInputNames } from '@archon/workflows/workflow-inputs';
import { type BindingCheck, missingCheckout } from './binding-acceptance';
import {
  selectStartedWorkflow,
  startedWorkflowInputProblems,
  type StartedWorkflow,
} from './binding-workflow';
import { undeclaredInputReads } from './declared-inputs';
import { discoverBindingWorkflows, type BindingDefinitionsDeps } from './definition-source';
import {
  bindingProjectKey,
  runEndedBindingProblems,
  type RunEndedStartsDependencies,
} from './run-ended';
import {
  followsPack,
  followsWorkflow,
  type AsksSettledBinding,
  type OnBinding,
} from './trigger-files';

/**
 * Every problem with a binding, read against the workflows of the project it launches in: the
 * workflow that fires it exists, in the pack that wrote the file when one did, and declares what
 * the binding reads of it (`firedWorkflowProblems`), and the started workflow exists and accepts
 * its inputs as a start would: `launch.inputs` and the mapped names, none undeclared and no required one missing.
 * With `checkout`, neither workflow may be pinned in place. `triggerChecks` reports it with the
 * rest. `startsStep` says whether the started workflow, as resolved, is a step of its item
 * (`observesItem`), as the static readers count a start; one that does not resolve is a problem
 * and counted as a step. `read` is false when the definitions could not be read.
 */
export async function onBindingCheck(
  file: OnBinding,
  deps: BindingDefinitionsDeps
): Promise<BindingCheck & { startsStep: boolean; read: boolean }> {
  const { binding, trigger } = file;
  const found = await discoverBindingWorkflows(file, deps);
  if ('refused' in found) return { ...found.refused, startsStep: true, read: false };
  const workflows = found.discovered.workflows.map(({ workflow }) => workflow);
  const fired = workflows.find(({ name, pack }) =>
    followsWorkflow(file, { workflowName: name, pack: pack?.key ?? null })
  );
  const started = selectStartedWorkflow(binding.launch, found.discovered);
  return {
    problems: [
      ...(fired ? firedWorkflowProblems(file, fired) : [unfollowedProblem(file, workflows)]),
      ...checkoutProblems(file, fired, started),
      ...startedWorkflowInputProblems(started, binding.launch.inputs, {
        mapped: Object.keys(trigger.inputs ?? {}),
      }),
    ],
    startsStep: !('workflow' in started && observesItem(started.workflow)),
    read: true,
  };
}

/**
 * Why no workflow of the project fires the binding: none has the name, or the one that has it
 * is not of the pack that wrote the file, whose runs never start it.
 */
function unfollowedProblem(file: OnBinding, workflows: readonly ResolvedWorkflow[]): string {
  const { workflowName } = file.trigger;
  const named = workflows.find(({ name }) => name === workflowName);
  if (named === undefined || file.pack === undefined)
    return `workflow '${workflowName}' is not in this project`;
  const owner = named.pack === undefined ? 'no pack' : `pack '${named.pack.key}'`;
  return `workflow '${workflowName}' in this project belongs to ${owner}, and pack '${file.pack.key}' wrote this binding, so no run of it starts this binding`;
}

/** What the workflow whose run fires the binding must declare for it. */
function firedWorkflowProblems(file: OnBinding, fired: ResolvedWorkflow): string[] {
  const declaredInputs = declaredInputNames(fired);
  switch (file.kind) {
    case 'runEnded': {
      const outcome = declaredOutcome(fired);
      return outcome
        ? runEndedBindingProblems(file.trigger, { outcomeForm: outcome.form, declaredInputs })
        : [`workflow '${fired.name}' declares no returns.outcome`];
    }
    case 'runFailed':
      return undeclaredInputReads(file.trigger.inputs, fired.name, declaredInputs);
    case 'asksSettled':
      return fired.result?.asks === undefined
        ? [`workflow '${fired.name}' declares no returns.asks`]
        : [
            ...undeclaredOptionProblems(file.trigger.option, fired),
            ...undeclaredInputReads(file.trigger.inputs, fired.name, declaredInputs),
          ];
  }
}

/**
 * A binding's `option` that no ask of the asking workflow can offer, when the workflow
 * declares its options: no answer would ever choose it, so the binding never starts.
 * Without declared options, each ask carries the options its run wrote, so there is nothing
 * to check against.
 */
function undeclaredOptionProblems(option: string | undefined, asking: ResolvedWorkflow): string[] {
  const offered = stageAskOptions(asking.result)?.map(({ id }) => id);
  if (option === undefined || offered === undefined || offered.includes(option)) return [];
  return [
    `option '${option}' is not one the asks of workflow '${asking.name}' offer (offered: ${offered.join(', ')}), so no answer starts this binding`,
  ];
}

/**
 * With `checkout`, both runs need a worktree: one to leave it, one to take it. A folder
 * project leaves no worktree either; that is known only when a start is prepared, which
 * refuses it then, naming it.
 */
function checkoutProblems(
  file: OnBinding,
  fired: ResolvedWorkflow | undefined,
  started: StartedWorkflow
): string[] {
  const { checkout } = file.trigger;
  if (checkout === undefined) return [];
  const problems: string[] = [];
  if (fired?.worktree?.enabled === false)
    problems.push(
      `workflow '${fired.name}' runs in place (worktree.enabled: false), so it leaves no checkout for checkout: ${checkout}`
    );
  if ('workflow' in started && started.workflow.worktree?.enabled === false)
    problems.push(
      `workflow '${started.workflow.name}' runs in place (worktree.enabled: false), so it cannot take the ${firingEvent(file).run} run's checkout`
    );
  return problems;
}

/**
 * The event that fires a binding: what the problems call it and the run it is about, and a key
 * for each of the events the binding starts on. Two files that share a key start on the same event.
 */
function firingEvent(file: OnBinding): { event: string; run: string; keys: unknown[] } {
  switch (file.kind) {
    case 'runEnded': {
      const { workflowName, outcome, linked } = file.trigger;
      // A linked binding starts the stage on other items, so it never collides with a
      // same-item one, nor with a linked one of another kind or end. Which items it names
      // does not part two files: both start the stage over the same link.
      const link = linked ? { kind: linked.kind, holder: linked.holder } : null;
      return { event: 'outcome', run: 'ended', keys: [[workflowName, outcome, link]] };
    }
    case 'runFailed':
      return { event: 'failure', run: 'failed', keys: [[file.trigger.workflowName]] };
    case 'asksSettled': {
      const { workflowName, settled, option } = file.trigger;
      // `any` starts on both settlements. A binding with `option` is compared by
      // `optionOverlaps` instead.
      const settlements = settled === 'any' ? ['answered', 'withdrawn'] : [settled];
      return {
        event: 'settlement',
        run: 'asking',
        keys: option === undefined ? settlements.map(as => [workflowName, as]) : [],
      };
    }
  }
}

/**
 * Why a binding that starts the workflow that fires it loops, or undefined when it does not.
 * One on settled asks is the intended use (the work runs again with the answers), and its
 * loop ends when a run leaves no asks. A run-failed one is judged only once its definitions
 * are `read`.
 */
function selfStart(file: OnBinding, read: boolean): string | undefined {
  const started = file.binding.launch.workflowName;
  switch (file.kind) {
    case 'runEnded': {
      const { workflowName, outcome, linked } = file.trigger;
      return selfStartRefusal(workflowName, started, {
        kind: 'run_ended',
        outcome,
        linked: linked !== undefined,
      });
    }
    case 'runFailed':
      return read
        ? selfStartRefusal(file.trigger.workflowName, started, { kind: 'run_failed' })
        : undefined;
    case 'asksSettled':
      return undefined;
  }
}

/**
 * What `trigger check` prints, one check per binding in input order: the binding check, plus
 * what no start is refused for. A missing `launch.cwd` (the binding is skipped and never
 * starts), a binding that loops (`selfStart`), two files that start the same stage on the same
 * event, and two that would both start when one option is chosen (`optionOverlaps`).
 */
export async function triggerChecks(
  bindings: readonly OnBinding[],
  deps: BindingDefinitionsDeps & Pick<RunEndedStartsDependencies, 'projectKeyOf'>
): Promise<BindingCheck[]> {
  const checked: {
    file: OnBinding;
    check: BindingCheck;
    project: string | null;
    stages: string[];
  }[] = [];
  for (const file of bindings) {
    const missing = await missingCheckout(file, deps.isKnownUser);
    if (missing !== null) {
      checked.push({ file, check: missing, project: null, stages: [] });
      continue;
    }
    const { cwd, workflowName } = file.binding.launch;
    // Starts match an item by project, so two checkouts of one project start the stage
    // twice; a path not registered yet is a project of its own.
    const project = (await bindingProjectKey(file, deps)) ?? cwd;
    const check = await onBindingCheck(file, deps);
    const loop = selfStart(file, check.read);
    if (loop !== undefined) check.problems.push(loop);
    const stages = firingEvent(file).keys.map(key =>
      JSON.stringify([file.kind, project, workflowName, key])
    );
    checked.push({ file, check, project, stages });
  }
  for (const own of checked) {
    const others = checked.filter(
      other =>
        other !== own &&
        followsPack(own.file, other.file.pack?.key) &&
        other.stages.some(stage => own.stages.includes(stage))
    );
    if (others.length > 0)
      own.check.problems.push(
        `binds the same ${firingEvent(own.file).event} to the same stage as ${others.map(({ file }) => file.file).join(', ')}: the stage starts once per file on the item`
      );
  }
  const asks = checked.flatMap(({ file, check, project }) =>
    file.kind === 'asksSettled' ? [{ file, check, project }] : []
  );
  const overlaps = optionOverlaps(
    asks.map(({ file }) => file),
    asks.map(({ project }) => project)
  );
  for (const [index, { check }] of asks.entries()) check.problems.push(...overlaps[index]);
  return checked.map(({ check }) => check);
}

/**
 * For each binding, the other files in its project on the same asking workflow that would
 * also start when an option it starts on is chosen, whatever stage each starts: a file
 * naming the same option, or one naming none that takes answers beside one that names it.
 * Two files naming no option are left to the stages they share, since several stages may start
 * on one settlement on purpose. A binding whose project is null is not compared.
 */
export function optionOverlaps(
  bindings: readonly AsksSettledBinding[],
  projects: readonly (string | null)[]
): string[][] {
  const takesAnswers = ({ trigger }: AsksSettledBinding): boolean =>
    trigger.settled !== 'withdrawn';
  return bindings.map((own, index) =>
    bindings.flatMap((other, at) => {
      if (at === index || projects[index] === null || projects[index] !== projects[at]) return [];
      const followed = { workflowName: other.trigger.workflowName, pack: other.pack?.key };
      if (!followsWorkflow(own, followed)) return [];
      const mine = own.trigger.option;
      const theirs = other.trigger.option;
      const option = mine ?? theirs;
      if (option === undefined || (mine !== undefined && theirs !== undefined && mine !== theirs))
        return [];
      if (!takesAnswers(own) || !takesAnswers(other)) return [];
      return [
        `starts when option '${option}' is chosen, as ${other.file} also does: both start on that answer`,
      ];
    })
  );
}

/**
 * The `stops` report of `archon trigger check`: the outcomes after which a run on an item
 * would stop the item, because nothing follows it (see `itemFate` and the `stopped`
 * attention item).
 */
import { existsSync } from 'node:fs';
import {
  declaredItemFate,
  declaredOutcome,
  outcomeValues,
} from '@archon/workflows/completed-outcome';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { discoverBindingWorkflows } from './checked-binding-workflows';
import type { BindingDefinitionsDeps } from './definition-source';
import {
  bindingProjectKey,
  type OnBinding,
  type OnBindingFile,
  type RunEndedStartsDependencies,
} from './run-ended';
import { onBindingCheck } from './on-binding-checks';
import { boundEnd } from './trigger-files';

/**
 * An outcome after which a run's item stops: see `runEndedStops`. `unless` names what the
 * workflow can leave instead (`returns.asks`, `returns.waits`); it stops only when it leaves
 * none.
 */
export interface RunEndedStop {
  project: string;
  workflow: string;
  outcome: string;
  unless: ('asks' | 'waits')[];
}

/** A binding and the workflows it names: the one it starts, and with `on` the one that fires it. */
interface NamedBinding {
  candidate: OnBinding | OnBindingFile;
  named: readonly string[];
}

/** A named binding that can start, with the project it launches in. */
interface PlacedBinding extends NamedBinding {
  project: string;
}

const stopKey = (project: string, workflow: string, outcome: string): string =>
  JSON.stringify([project, workflow, outcome]);

/** The outcomes of `workflow` that stop its item (`declaredItemFate`), given what is bound. */
function workflowStops(
  workflow: ResolvedWorkflow,
  project: string,
  bound: ReadonlySet<string>
): RunEndedStop[] {
  const outcome = declaredOutcome(workflow);
  if (outcome === undefined) return [];
  const unless = [
    ...(workflow.result?.asks !== undefined ? (['asks'] as const) : []),
    ...(workflow.result?.waits !== undefined ? (['waits'] as const) : []),
  ];
  return outcomeValues(outcome.form)
    .filter(
      value =>
        declaredItemFate(workflow, value, bound.has(stopKey(project, workflow.name, value))) ===
        'stops'
    )
    .map(value => ({ project, workflow: workflow.name, outcome: value, unless }));
}

/**
 * The outcomes after which a run on an item would stop it, per project the bindings launch
 * in: each value a workflow's declared outcome can take that does not end the item
 * (`returns.ends`) and that no usable run-ended file in the project binds to a step on the
 * item itself, of a workflow that is a step (not `observes: true`). A file is usable when its
 * binding check passes, as the pack graph counts it, and a `linked` file
 * starts on other items. A workflow that declares `returns.asks` or `returns.waits` stops
 * its item only when a run leaves none, which `unless` says. The workflows read are the ones
 * the bindings name: the one each starts, and for those with `on` the one that ended, failed or
 * asked. `others` are the bindings without `on` (fire-only or timer). Each binding's workflows
 * are read from its own definitions (`discoverBindingWorkflows`), as its check and its start
 * read them; what is bound is project-wide. A report, not a problem: the attention queue lists the item when it stops.
 */
export async function runEndedStops(
  on: readonly OnBinding[],
  others: readonly OnBindingFile[],
  deps: BindingDefinitionsDeps & Pick<RunEndedStartsDependencies, 'projectKeyOf'>
): Promise<RunEndedStop[]> {
  const started = ({ binding }: OnBindingFile): string => binding.launch.workflowName;
  const { read, bound } = await placeBindings(
    [
      ...on.map(file => ({ candidate: file, named: [started(file), file.trigger.workflowName] })),
      ...others.map(file => ({ candidate: file, named: [started(file)] })),
    ],
    deps
  );
  const stops = new Map<string, RunEndedStop>();
  for (const named of read)
    for (const stop of await bindingStops(named, bound, deps))
      stops.set(stopKey(stop.project, stop.workflow, stop.outcome), stop);
  return [...stops.values()];
}

/**
 * Each binding that can start, with its project, and every outcome a usable run-ended file
 * binds to a step on the item: one that starts a workflow observing its item starts no step.
 */
async function placeBindings(
  bindings: readonly NamedBinding[],
  deps: BindingDefinitionsDeps & Pick<RunEndedStartsDependencies, 'projectKeyOf'>
): Promise<{ read: PlacedBinding[]; bound: Set<string> }> {
  const read: PlacedBinding[] = [];
  const bound = new Set<string>();
  for (const { candidate, named } of bindings) {
    // A binding whose checkout is gone never starts; `triggerChecks` reports it.
    if (!existsSync(candidate.binding.launch.cwd)) continue;
    const project = (await bindingProjectKey(candidate, deps)) ?? candidate.binding.launch.cwd;
    if ('kind' in candidate) {
      const end = boundEnd(candidate);
      if (end !== null && end.linked === undefined) {
        const { refusals, startsStep } = await onBindingCheck(candidate, deps);
        if (refusals.length === 0 && startsStep)
          bound.add(stopKey(project, end.workflowName, end.outcome));
      }
    }
    read.push({ project, candidate, named });
  }
  return { read, bound };
}

/** The stops of the workflows one binding names, read from its own definitions. */
async function bindingStops(
  { project, candidate, named }: PlacedBinding,
  bound: ReadonlySet<string>,
  deps: BindingDefinitionsDeps
): Promise<RunEndedStop[]> {
  const found = await discoverBindingWorkflows(candidate, deps);
  // Definitions that cannot be read are reported by the binding checks.
  if ('refused' in found) return [];
  return found.discovered.workflows
    .filter(({ workflow }) => named.includes(workflow.name))
    .flatMap(({ workflow }) => workflowStops(workflow, project, bound));
}

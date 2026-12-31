/**
 * The reads a binding makes of a run's own inputs (`{ input: <name> }`) that its workflow does
 * not declare. Run-ended, run-failed, asks-settled and wake bindings read a run's inputs the
 * same way, so every check of them uses these: `trigger check`, `pack bindings`,
 * `validate workflows`, before a wake meets its wait, and each start, whose inputs are mapped
 * (`mappedInputs`) only from `RunInputs`, which say what the run's workflow declares.
 */
import type { JsonValue } from '@archon/workflows/output-ref';
import { packWorkflowName } from '@archon/workflows/pack-graph';
import { kindedPackBinding, type PackBinding } from '@archon/workflows/schemas/pack-bindings';
import { readsRunInput } from '@archon/workflows/schemas/binding-input-source';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { declaredInputNames } from '@archon/workflows/workflow-inputs';

/**
 * Each input of a binding that reads, as `{ input }`, a name the run it reads from does not
 * declare: `workflowName`, the workflow whose run ended, failed, left the asks or left the met
 * wait. Such a read would map nothing on every start, so each is refused where the binding is
 * checked; the caller names the binding.
 */
export function undeclaredInputReads(
  inputs: Readonly<Record<string, unknown>> | undefined,
  workflowName: string,
  declaredInputs: readonly string[]
): string[] {
  return Object.entries(inputs ?? {}).flatMap(([target, source]) =>
    typeof source === 'object' &&
    source !== null &&
    readsRunInput(source) &&
    !declaredInputs.includes(source.input)
      ? [`input '${target}' reads '${source.input}', which '${workflowName}' does not declare`]
      : []
  );
}

/**
 * The inputs of the run a binding reads from, with the names its workflow declares, or why the
 * definition that declares them cannot be read. `checkedBeforeWake` is a wake start's: its reads
 * are checked before its transaction (`createWakeMapping`), which lets a run that recorded no
 * source through.
 */
export type RunInputs =
  | {
      run: Pick<WorkflowRun, 'workflow_name'>;
      declaredInputs: readonly string[];
      inputs: Readonly<Record<string, JsonValue>>;
    }
  | { checkedBeforeWake: true; inputs: Readonly<Record<string, JsonValue>> }
  | { unreadable: string };

/**
 * Why a start's inputs do not map. `link_refused` when the items the run links to could not be
 * read or hold no such link, `launch_preparation_failed` when what the run's workflow declares
 * could not be read. No `reason` is the binding's own fault: `inputs_unmapped`.
 */
export interface UnmappedInputs {
  missing: string;
  reason?: 'link_refused' | 'launch_preparation_failed';
}

/**
 * Why a binding with `sources` cannot start from `from`: it reads an input the run's workflow
 * does not declare, or what that workflow declares cannot be read, which is not the binding's
 * fault, so a retry may start it. Undefined when it reads none of the run's inputs, or when
 * they were not given (`runInputValue` refuses that read).
 */
export function refusedRunInputs(
  sources: Readonly<Record<string, object>> | undefined,
  from: RunInputs | undefined
): UnmappedInputs | undefined {
  if (from === undefined || !Object.values(sources ?? {}).some(readsRunInput)) return undefined;
  if ('unreadable' in from)
    return { missing: from.unreadable, reason: 'launch_preparation_failed' };
  if ('checkedBeforeWake' in from) return undefined;
  const problems = undeclaredInputReads(sources, from.run.workflow_name, from.declaredInputs);
  return problems.length === 0 ? undefined : { missing: problems.join('; ') };
}

/** The run's input `name`, undefined when the run was not given it, or why it cannot be read. */
export function runInputValue(
  name: string,
  from: RunInputs | undefined
): { value: JsonValue | undefined } | string {
  if (from === undefined) return "the run's inputs were not read";
  return 'unreadable' in from ? from.unreadable : { value: from.inputs[name] };
}

/**
 * A pack's wake binding's undeclared reads, against `stages`, the pack's workflows as loaded,
 * with the waiting workflow's name as loaded. Undefined for any other binding, and for a
 * `wake.workflow` that is not one of `stages`, which the checks of a binding's workflow
 * names report.
 */
export function packWakeInputProblems(
  binding: PackBinding,
  stages: readonly ResolvedWorkflow[]
): { waiting: string; problems: string[] } | undefined {
  const kinded = kindedPackBinding(binding);
  const wake = kinded.kind === 'event' ? kinded.binding.wake : undefined;
  if (wake === undefined) return undefined;
  const name = packWorkflowName(
    stages.map(stage => stage.name),
    wake.workflow
  );
  const waiting = stages.find(stage => stage.name === name);
  if (waiting === undefined) return undefined;
  return {
    waiting: waiting.name,
    problems: undeclaredInputReads(binding.inputs, wake.workflow, declaredInputNames(waiting)),
  };
}

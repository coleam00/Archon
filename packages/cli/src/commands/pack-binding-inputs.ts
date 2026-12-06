/**
 * What `archon pack bindings` checks of a binding's inputs against the pack's workflows as
 * loaded, before anything is written: each refusal names the binding and writes nothing.
 */
import { githubSourceBindingSchema } from '@archon/adapters/forge/github/source-config';
import { startedWorkflowInputProblems } from '@archon/core/workflows/binding-workflow';
import { packWakeInputProblems } from '@archon/core/workflows/declared-inputs';
import type { PackBinding } from '@archon/workflows/schemas/pack-bindings';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';

function refuse(kind: string, problems: readonly string[]): void {
  if (problems.length > 0)
    throw new Error([`${kind} have problems:`, ...problems, 'Nothing was written.'].join('\n'));
}

/**
 * A wake binding's `{ input }` reads a run of its `wake.workflow`, so a name that workflow
 * does not declare would map nothing on every start: refused here, before an event arrives.
 */
export function assertWakeInputs(
  id: string,
  binding: PackBinding,
  workflows: readonly ResolvedWorkflow[]
): void {
  const problems = packWakeInputProblems(binding, workflows)?.problems ?? [];
  refuse(
    'Wake bindings',
    problems.map(problem => `  Binding '${id}': ${problem}`)
  );
}

/**
 * An event binding's at-limit workflow starts with the binding's inputs when its limit
 * refuses a start, so it must load and take them, by the check a start of it runs, read from
 * the binding as generated: its literals resolved, and the names the event and a met wait
 * map. Nothing else checks it before the limit is reached: a run-ended or asks-settled
 * binding's is checked with its started workflow, and a timer's or fire-only file's by
 * `archon trigger check`.
 */
export function assertEventAtLimit(
  { id, kind, document }: { id: string; kind: string; document: unknown },
  workflows: readonly ResolvedWorkflow[]
): void {
  if (kind !== 'event') return;
  const binding = githubSourceBindingSchema.parse(document);
  const name = binding.limit?.atLimit;
  if (name === undefined) return;
  const workflow = workflows.find(stage => stage.name === name);
  const { wake } = binding;
  const mapped = [...Object.keys(binding.inputMapping), ...Object.keys(wake?.inputs ?? {})];
  if (wake?.input !== undefined) mapped.push(wake.input);
  const problems = startedWorkflowInputProblems(
    workflow ? { workflow } : { refused: `workflow '${name}' failed to load` },
    binding.launch.inputs,
    { mapped }
  );
  refuse(
    'Event bindings',
    problems.map(problem => `  Binding '${id}' (limit.at_limit): ${problem}`)
  );
}

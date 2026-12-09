/**
 * What `archon pack bindings` checks of a binding's inputs against the pack's workflows as
 * loaded, before anything is written: each refusal names the binding and writes nothing.
 */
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

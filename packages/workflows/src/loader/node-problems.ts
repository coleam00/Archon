import type { NodeLoadProblem } from '../schemas/workflow';

/** The load error text that reports `problems`. */
export function nodeProblemsText(problems: readonly NodeLoadProblem[]): string {
  return problems
    .map(({ nodeId, field, message }) =>
      field === undefined ? message : `Node '${nodeId}' field '${field}': ${message}`
    )
    .join('; ');
}

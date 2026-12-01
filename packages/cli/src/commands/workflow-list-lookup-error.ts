import type { WorkflowLoadError } from '@archon/workflows/schemas/workflow';

/**
 * `workflow list <name>` names no loadable workflow. Its own module, so the route can
 * test for it with `instanceof` without loading the list command and workflow discovery.
 */
export class WorkflowListLookupError extends Error {
  readonly loadErrors: readonly WorkflowLoadError[];

  constructor(message: string, loadErrors: readonly WorkflowLoadError[]) {
    super(message);
    this.name = 'WorkflowListLookupError';
    this.loadErrors = loadErrors;
  }
}

/**
 * The exit code of every refusal, apart from success (0) and a usage or other failure (1):
 * an operator operation's, and a schedule command's. The JSON `refusal.code` says which
 * refusal; scripts branch on it, never on the message.
 */
export const OPERATION_REFUSAL_EXIT = 2;

/**
 * The exit code of a wait whose deadline came first: `workflow wait`, `workflow runs --item
 * --wait`, and `workflow attention --wait`. It keeps "nothing yet" apart from an answer (0)
 * and a failure (1).
 */
export const WAIT_DEADLINE_EXIT = 3;

/**
 * Reserved launcher/child status for a workflow that ran and recorded failure. A plain non-zero
 * status cannot distinguish that outcome from a child that died during the startup window.
 */
export const DETACHED_RUN_FAILED_EXIT_CODE = 90;

/** The reserved status is private to detached children; foreground workflow failures stay at 1. */
export class WorkflowRunFailedError extends Error {
  readonly exitCode: number;

  constructor(reason: string | undefined, detachedChild: boolean) {
    super(`Workflow failed: ${String(reason)}`);
    this.name = 'WorkflowRunFailedError';
    this.exitCode = detachedChild ? DETACHED_RUN_FAILED_EXIT_CODE : 1;
  }
}

/** Continuation commands wrap failures, so preserve a workflow-owned status through causes. */
export function resolveCliExitCode(error: unknown): number {
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    if (current instanceof WorkflowRunFailedError) return current.exitCode;
  }
  return 1;
}

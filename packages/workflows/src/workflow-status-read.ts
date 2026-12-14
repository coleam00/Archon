export class WorkflowStatusReadError extends Error {
  override readonly name = 'WorkflowStatusReadError';

  /**
   * `workflowRunId` is null when the status came from an aggregate that read no run: the
   * counts group by status without naming a row, so only an unknown status there pays a read
   * to name one, and a row deleted in between leaves nothing to name.
   */
  constructor(
    readonly workflowRunId: string | null,
    readonly storedStatus: string
  ) {
    super(
      `Unsupported workflow run status${workflowRunId === null ? '' : ` for run ${workflowRunId}`}: ${JSON.stringify(storedStatus)}`
    );
  }
}

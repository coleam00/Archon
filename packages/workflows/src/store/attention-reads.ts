/** Attention wait start and workflow notice raw row shapes persisted in workflow events. */

/** One attention wait as its `wait_started` row recorded it. */
export interface AttentionWaitStart {
  runId: string;
  startedAt: string;
  /** The row's raw `data`: its labels and ask record, as far as the row recorded them. */
  data: Record<string, unknown>;
}

/** One `workflow_notice` row as recorded. */
export interface WorkflowNoticeRow {
  runId: string;
  at: string;
  /** The row's raw `data`; `listWorkflowNotices` reads it. */
  data: Record<string, unknown>;
}

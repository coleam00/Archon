/** The store read of where waits began: their `wait_started` rows. */
import type { WorkflowWaitContext } from '../schemas/workflow-run';

/** One wait as its `wait_started` row recorded it. */
export interface WaitStart {
  runId: string;
  workflowName: string;
  /** The run's codebase. */
  codebaseId: string | null;
  startedAt: string;
  /** The row's raw `data`, as far as the row recorded it (`waitStartedEvent`). */
  data: Record<string, unknown>;
}

/** What `IWaitStartStore.listWaitStarts` reads. */
export interface WaitStartsQuery {
  kind: WorkflowWaitContext['kind'];
  codebaseId?: string;
}

export interface IWaitStartStore {
  /**
   * The `wait_started` row of every wait of one kind, open or over, on the install or in one
   * codebase, oldest first, for runs that still exist. Rows are raw: `countAttentionWaitStarts`
   * and `readLimitWaits` decide which count.
   */
  listWaitStarts(query: WaitStartsQuery): Promise<WaitStart[]>;
}

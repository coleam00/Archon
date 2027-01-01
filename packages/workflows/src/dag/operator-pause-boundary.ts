import type { WorkflowDeps } from '../deps';
import { operatorPause } from '../schemas';
import { getLog } from './log';

/**
 * Where a run stops for an operator's pause request (`archon workflow pause`): before the
 * next layer or node of the run's own graph, the next round of a loop in it, or the next item
 * of a list in it. `RunLayersContext.operatorPause` carries it, and only the top-level walk
 * has one, so a round or an item that has started finishes whole. `reached` is set once
 * something stopped for the request; everything else then stops at its own next boundary, and
 * the caller pauses the run.
 */
export class OperatorPauseBoundary {
  reached = false;

  constructor(
    private readonly store: Pick<WorkflowDeps['store'], 'getWorkflowRun'>,
    private readonly runId: string
  ) {}

  /**
   * True, and `reached`, when the run carries a pending request. Ask only while there is more
   * to start: a request with nothing left to hold back lets the work complete. A failed read
   * never stops the run: failing it over the read would destroy the work the pause exists to
   * keep, and the next boundary reads again.
   */
  async stopsHere(): Promise<boolean> {
    if (this.reached) return true;
    let run;
    try {
      run = await this.store.getWorkflowRun(this.runId);
    } catch (err) {
      getLog().warn({ err, workflowRunId: this.runId }, 'dag.operator_pause_read_failed');
      return false;
    }
    if (run === null || operatorPause(run)?.state !== 'requested') return false;
    getLog().info({ workflowRunId: this.runId }, 'dag.operator_pause_boundary_reached');
    this.reached = true;
    return true;
  }
}

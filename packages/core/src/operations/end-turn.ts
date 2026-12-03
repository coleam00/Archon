import { planEndTurn } from '@archon/workflows/end-turn-request';
import type { IWorkflowStore } from '@archon/workflows/store';

export type EndTurnRefusalReason =
  | 'not_found'
  | 'not_running'
  | 'nothing_stalled'
  | 'unreadable_attention';

export type RequestEndTurnResult =
  | { kind: 'recorded'; nodes: string[] }
  | { kind: 'refused'; reason: EndTurnRefusalReason };

/**
 * Record the operator's request to end every stalled turn on `runId`. The write is
 * conditional on the run still running, and it records a request rather than ending
 * anything: a live owner acts only while the same stall is still observed.
 */
export async function requestEndTurn(
  store: Pick<IWorkflowStore, 'getWorkflowRun' | 'updateWorkflowRunMetadataIfRunning'>,
  runId: string
): Promise<RequestEndTurnResult> {
  const run = await store.getWorkflowRun(runId);
  if (run === null) return { kind: 'refused', reason: 'not_found' };
  const plan = planEndTurn(run);
  if (plan.kind === 'refused') return { kind: 'refused', reason: plan.reason };
  if (!(await store.updateWorkflowRunMetadataIfRunning(runId, plan.metadata)))
    return { kind: 'refused', reason: 'not_running' };
  return {
    kind: 'recorded',
    nodes: [...new Set(plan.calls.map(call => call.nodeId))],
  };
}

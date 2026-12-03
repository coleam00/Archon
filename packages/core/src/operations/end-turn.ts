import {
  planEndTurn,
  type EndTurnPlan,
  type StallIdentity,
} from '@archon/workflows/end-turn-request';
import type { IWorkflowStore } from '@archon/workflows/store';

/** The plan's own refusal reasons, plus a run this store cannot find or a stale confirmation. */
export type EndTurnRefusalReason =
  | 'not_found'
  | 'stalls_changed'
  | Extract<EndTurnPlan, { kind: 'refused' }>['reason'];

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
  runId: string,
  observed?: readonly StallIdentity[]
): Promise<RequestEndTurnResult> {
  const run = await store.getWorkflowRun(runId);
  if (run === null) return { kind: 'refused', reason: 'not_found' };
  const plan = planEndTurn(run);
  if (plan.kind === 'refused') return { kind: 'refused', reason: plan.reason };
  // A confirmed request names the stalls the operator saw, so a stall that appeared
  // after that view is not ended without them seeing it.
  if (observed !== undefined && !sameStalls(observed, plan.calls))
    return { kind: 'refused', reason: 'stalls_changed' };
  if (!(await store.updateWorkflowRunMetadataIfRunning(runId, plan.metadata)))
    return { kind: 'refused', reason: 'not_running' };
  return {
    kind: 'recorded',
    nodes: [...new Set(plan.calls.map(call => call.nodeId))],
  };
}

function sameStalls(
  observed: readonly StallIdentity[],
  current: readonly StallIdentity[]
): boolean {
  const key = (s: StallIdentity): string => `${s.streamId}\u0000${s.toolCallId}\u0000${s.raisedAt}`;
  const seen = new Set(observed.map(key));
  const now = new Set(current.map(key));
  return seen.size === now.size && [...seen].every(k => now.has(k));
}

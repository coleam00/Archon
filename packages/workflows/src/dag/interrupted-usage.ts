import { isWorkflowExecutionInterruption } from '../execution-interruption';
import { addUnreportedChildUsage, childrenOfNodes } from './child-usage';
import type { IWorkflowStore } from '../store';
import { childRunUsage } from './child-run';
import type { RunUsageFigures } from './usage';

export async function readInterruptedRunUsage(
  store: Pick<IWorkflowStore, 'getDagResumeSnapshot' | 'findChildRuns'>,
  runId: string,
  error: unknown
): Promise<RunUsageFigures> {
  const durable = await store.getDagResumeSnapshot(runId);
  if (!isWorkflowExecutionInterruption(error)) return durable;
  const unsettled = durable.unsettledChildNodes;
  if (unsettled === undefined || unsettled.size === 0) return durable;
  const children = childrenOfNodes(await store.findChildRuns(runId), unsettled);
  // This roll-up is telemetry only. Recovery still seeds from durable node events.
  return addUnreportedChildUsage(
    durable,
    durable.reportedChildUsage,
    children.map(({ run }) => ({ runId: run.id, usage: childRunUsage(run) }))
  );
}

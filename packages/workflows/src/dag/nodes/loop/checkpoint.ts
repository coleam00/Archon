import { nodeInvocationKey, readNodeRecordEvent } from '../../../node-record-reader';
import type { SerializedNodeData } from '../../../node-record-serialization';
import type { LoopCheckpoint } from '../../../schemas/node-execution';
import type { RunLayersContext } from '../../run-context';

/** Where a paused loop goes on, and the record it was suspended with. */
export interface SavedLoopCheckpoint extends LoopCheckpoint {
  record: SerializedNodeData;
}

/**
 * The checkpoint a loop node resumes from when an operator's pause stopped it between two
 * rounds; undefined when its latest lifecycle is anything else. A loop suspended there whose
 * checkpoint cannot be read fails: starting over would run finished rounds again.
 */
export async function readLoopCheckpoint(
  ctx: Pick<RunLayersContext, 'deps' | 'workflowRun' | 'unfinishedInvocations' | 'loopGroupPath'>,
  stepName: string
): Promise<SavedLoopCheckpoint | undefined> {
  const suspended = ctx.unfinishedInvocations?.get(nodeInvocationKey(stepName, ctx.loopGroupPath));
  if (suspended?.lifecycle.status !== 'suspended' || suspended.lifecycle.point !== 'iteration')
    return undefined;
  const runId = ctx.workflowRun.id;
  const rows = await ctx.deps.store.listEventsForRuns([runId], ['node_suspended']);
  const row = (rows.get(runId) ?? []).filter(({ step_name }) => step_name === stepName).at(-1);
  const record = row && readNodeRecordEvent(row);
  const checkpoint = record?.data.loop_checkpoint;
  if (checkpoint === undefined || record?.metadata?.attempt.id !== suspended.attempt.id) {
    throw new Error(
      `Loop '${stepName}' was paused between two rounds, but where it goes on cannot be read`
    );
  }
  return { ...checkpoint, record: record.data };
}

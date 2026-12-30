import { foldDagResumeSnapshot } from '../../../dag-resume-snapshot';
import {
  nodeInvocationKey,
  readNodeRecordEvent,
  type ReadExecutionEvent,
} from '../../../node-record-reader';
import { isExecutionEvent } from '../../../node-record-serialization';
import { definedOutputPaths, type NodeOutput } from '../../../schemas';
import { NODE_STATE_EVENT_TYPES, type IWorkflowStore } from '../../../store';
import type { WorkflowEventRow } from '../../../schemas/workflow-event';
import type { NodeInvocation } from '../../../schemas/node-execution';
import type { InterruptedIteration, LoopGroupRun } from './loop-group-state';

type PreviousIterationRun = Pick<LoopGroupRun, 'node' | 'bodyNodes' | 'bodyStepNamePrefix'> & {
  ctx: Pick<LoopGroupRun['ctx'], 'workflowRun' | 'loopGroupPath'> & {
    deps: { store: Pick<IWorkflowStore, 'listEventsForRuns'> };
  };
  resume: Pick<LoopGroupRun['resume'], 'resumeIteration'>;
};

export async function restorePreviousIteration(
  run: PreviousIterationRun
): Promise<Map<string, NodeOutput>> {
  const outputs = new Map<string, NodeOutput>();
  const iteration = run.resume.resumeIteration - 1;
  if (iteration === 0) return outputs;
  const runId = run.ctx.workflowRun.id;
  const events = await run.ctx.deps.store.listEventsForRuns([runId], NODE_STATE_EVENT_TYPES);
  const latest = selectPreviousIterationRows(run, iteration, events.get(runId) ?? []);
  // Select before folding: only this invocation's final evidence may read spill files.
  const snapshot = await foldDagResumeSnapshot([...latest.values()], runId);
  for (const body of run.bodyNodes) {
    const path = run.bodyStepNamePrefix + body.id;
    const row = latest.get(path);
    if (row?.event_type === 'node_skipped') continue;
    if (row?.event_type !== 'node_completed')
      throw restorationError(run, iteration, body.id, 'completed history unavailable');
    const prior = snapshot.completedNodeOutputs.get(path);
    if (!prior || prior.outputTruncation)
      throw restorationError(run, iteration, body.id, 'full historical output unavailable');
    const declaredOutputPaths = definedOutputPaths(body) ?? prior.declaredOutputPaths;
    outputs.set(body.id, {
      ...prior,
      state: 'completed',
      ...(declaredOutputPaths !== undefined ? { declaredOutputPaths } : {}),
    });
  }
  return outputs;
}

function restorationError(
  run: PreviousIterationRun,
  iteration: number,
  bodyId: string,
  reason: string
): Error {
  return new Error(
    `Loop group '${run.node.id}' cannot restore iteration ${String(iteration)} node '${bodyId}': ${reason}`
  );
}

/**
 * The round a failed, interrupted or operator-paused run stopped in: the highest iteration
 * of THIS group invocation that has any body row, and whether every body node finished in it
 * (its latest row there is completed or skipped). Undefined when no body row was written.
 * `rounds` holds the records of every round up to it, which the owner sessions are restored
 * from.
 *
 * Only rows after the group execution `invocationId` first started count. A retry of that
 * execution reuses its id, so its earlier rounds stay; an earlier execution of the group
 * (one that completed before an `always_run` re-execution) has another id and is ignored.
 */
export async function findInterruptedIteration(
  run: Omit<PreviousIterationRun, 'resume'>,
  invocationId: string
): Promise<Omit<InterruptedIteration, 'checked' | 'session'> | undefined> {
  const runId = run.ctx.workflowRun.id;
  const events = await run.ctx.deps.store.listEventsForRuns([runId], NODE_STATE_EVENT_TYPES);
  const rows = events.get(runId) ?? [];
  const groupPath = run.bodyStepNamePrefix.slice(0, -1);
  const executionStart = rows.findIndex(
    row =>
      row.step_name === groupPath &&
      row.event_type === 'node_started' &&
      readNodeRecordEvent(row)?.metadata?.invocation.id === invocationId
  );
  if (executionStart === -1) {
    throw new Error(
      `Loop group '${run.node.id}' cannot find the iteration it stopped in: the start of its execution is missing`
    );
  }
  const rounds = new Map<number, Map<string, ReadExecutionEvent>>();
  for (const { record, iteration } of ownBodyRecords(
    run,
    rows.slice(executionStart),
    (stepName, reason) =>
      new Error(
        `Loop group '${run.node.id}' cannot find the iteration it stopped in from node '${stepName}': ${reason}`
      )
  )) {
    if (iteration === undefined) continue;
    const round = rounds.get(iteration) ?? new Map<string, ReadExecutionEvent>();
    round.set(record.path.slice(run.bodyStepNamePrefix.length), record);
    rounds.set(iteration, round);
  }
  if (rounds.size === 0) return undefined;
  const interrupted = Math.max(...rounds.keys());
  const finished = run.bodyNodes.every(body => {
    const eventType = rounds.get(interrupted)?.get(body.id)?.eventType;
    return eventType === 'node_completed' || eventType === 'node_skipped';
  });
  return { iteration: interrupted, finished, rounds };
}

function selectPreviousIterationRows(
  run: PreviousIterationRun,
  iteration: number,
  rows: readonly WorkflowEventRow[]
): Map<string, WorkflowEventRow> {
  const latest = new Map<string, WorkflowEventRow>();
  const records = ownBodyRecords(
    run,
    [...rows].reverse(),
    (stepName, reason) => restorationError(run, iteration, stepName, reason),
    // Once the target's latest row is found, older opaque records cannot supersede it.
    stepName => latest.has(stepName)
  );
  for (const { row, record, iteration: ranIn } of records) {
    if (ranIn === iteration) latest.set(record.path, row);
  }
  return latest;
}

/**
 * This group's body rows in `rows` order, each with the iteration of THIS group invocation
 * it ran in. The iteration is undefined for a row from another invocation of the group, such
 * as one under another iteration of an enclosing group. Rows that carry no execution of
 * their own (replay markers, a scheduled retry) are skipped; a row without readable lineage
 * fails rather than being guessed.
 */
function* ownBodyRecords(
  run: Omit<PreviousIterationRun, 'resume'>,
  rows: readonly WorkflowEventRow[],
  fail: (stepName: string, reason: string) => Error,
  skip?: (stepName: string) => boolean
): Generator<{
  row: WorkflowEventRow;
  record: ReadExecutionEvent;
  iteration: number | undefined;
}> {
  const bodyPaths = new Set(run.bodyNodes.map(body => run.bodyStepNamePrefix + body.id));
  for (const row of rows) {
    const stepName = row.step_name;
    if (
      !stepName ||
      !bodyPaths.has(stepName) ||
      skip?.(stepName) ||
      !isExecutionEvent(row.event_type)
    )
      continue;
    const record = readLineage(row, stepName, fail);
    yield {
      row,
      record,
      iteration: ownIteration(run, record.metadata.invocation.loopPath),
    };
  }
}

function readLineage(
  row: WorkflowEventRow,
  stepName: string,
  fail: (stepName: string, reason: string) => Error
): ReadExecutionEvent {
  let record;
  try {
    record = readNodeRecordEvent(row);
  } catch (cause) {
    throw new Error(fail(stepName, 'invalid historical execution record').message, { cause });
  }
  if (!record?.metadata) throw fail(stepName, 'historical invocation lineage unavailable');
  return { ...record, metadata: record.metadata };
}

/** The iteration of THIS group invocation a body row's loop path ran in, if it is one. */
function ownIteration(
  run: Omit<PreviousIterationRun, 'resume'>,
  loopPath: NodeInvocation['loopPath']
): number | undefined {
  const enclosing = run.ctx.loopGroupPath;
  const frame = loopPath[enclosing.length];
  if (loopPath.length !== enclosing.length + 1 || frame?.groupId !== run.node.id) return undefined;
  return nodeInvocationKey('', loopPath.slice(0, -1)) === nodeInvocationKey('', enclosing)
    ? frame.iteration
    : undefined;
}

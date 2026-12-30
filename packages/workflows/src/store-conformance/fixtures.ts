import type { ItemAct } from '../schemas/item-act';
import { expect } from 'bun:test';
import type { AttentionAnswerWrite, IWorkflowStore, RunOwnerLease } from '../store';
import type { ToolCallAttention, WorkflowWaitContext, WorkflowRun } from '../schemas/workflow-run';

/**
 * A live-owner lease for tests that drive a store directly. The one test-side cast: only
 * core's `startRunLiveOwner` mints a real one, and the store reads nothing but these two.
 */
export function testRunOwnerLease(runId: string, { held = true } = {}): RunOwnerLease {
  return { runId, isHeld: () => held } as RunOwnerLease;
}

// Host records referenced by the port's inputs must exist in relational targets.
export const CONFORMANCE_CODEBASE_ID = '00000000-0000-4000-8000-000000003643';
export const CONFORMANCE_CONVERSATION_ID = '00000000-0000-4000-8001-000000003643';
export const wait: Extract<WorkflowWaitContext, { kind: 'time' }> = {
  owner: 'node',
  nodeId: 'wait',
  kind: 'time',
  waitingSince: '2026-01-01T00:00:00.000Z',
  resumeAt: '2026-01-02T00:00:00.000Z',
};
export const attentionWait: Extract<WorkflowWaitContext, { kind: 'attention' }> = {
  owner: 'node',
  nodeId: 'ask',
  kind: 'attention',
  waitingSince: '2026-01-01T00:00:00.000Z',
  message: 'Which base?',
  pauseId: 'ask-1',
  form: 'select',
  options: [{ id: 'use-main' }, { id: 'use-dev' }],
};
/** `attentionWait` with a deadline, long past or `deadlineAt`. */
export const questionDue = (deadlineAt = '2026-01-02T00:00:00.000Z'): typeof attentionWait => ({
  ...attentionWait,
  deadlineAt,
});
/** A call the engine raised as stalled on `streamId`. */
export const stalledCall = (
  streamId: string,
  call: Partial<ToolCallAttention> = {}
): ToolCallAttention => ({
  streamId,
  nodeId: 'inspect',
  provider: 'codex',
  toolCallId: 'call-1',
  name: 'shell',
  title: 'find / -name zod',
  startedAt: '2026-12-07T02:30:00.000Z',
  lastProgressAt: '2026-12-07T02:36:00.000Z',
  raisedAt: '2026-12-07T03:06:00.000Z',
  thresholdMs: 1_800_000,
  ...call,
});
/** Pause a running run at an attention wait: the ordinary way a run waits for an answer. */
export const pauseAtAttention = (
  store: Pick<IWorkflowStore, 'pauseWorkflowRunForWait'>,
  id: string,
  pause: Extract<WorkflowWaitContext, { kind: 'attention' }> = attentionWait
): Promise<void> =>
  store.pauseWorkflowRunForWait(id, pause, { kind: 'started', stepName: pause.nodeId });
/** Pause a running run blocked on its sub-runs, as a `workflow:` node does. */
export const blockOnChildren = (
  store: Pick<IWorkflowStore, 'pauseWorkflowRunForWait'>,
  id: string,
  childRunIds: string[],
  nodeId = 'each'
): Promise<void> =>
  store.pauseWorkflowRunForWait(
    id,
    {
      owner: 'node',
      nodeId,
      kind: 'children',
      pauseId: `${nodeId}-children`,
      waitingSince: '2026-01-01T00:00:00.000Z',
      childRunIds,
      unspawnedItems: 0,
    },
    { kind: 'started', stepName: nodeId }
  );
export const answeredAttention = (
  answer: string,
  pause: Extract<WorkflowWaitContext, { kind: 'attention' }> = attentionWait
): Extract<WorkflowWaitContext, { kind: 'attention' }> => ({
  ...pause,
  answer: { decision: answer, text: '' },
  answeredVia: 'cli',
  answeredAt: '2026-01-01T00:05:00.000Z',
});
export const attentionAnswer = (
  decision: string,
  pauseId = 'ask-1',
  answeredBy?: AttentionAnswerWrite['answeredBy']
): AttentionAnswerWrite => ({
  pauseId,
  answer: { decision, text: '' },
  answeredVia: 'cli',
  ...(answeredBy === undefined ? {} : { answeredBy }),
  answeredAt: '2026-01-01T00:05:00.000Z',
});
export const schedule = {
  reason: 'quota' as const,
  attempt: 1,
  maxAttempts: 3,
  resumeAt: wait.resumeAt,
  deadlineAt: '2026-01-03T00:00:00.000Z',
};
/** Fail a run as an older binary did, with its quota schedule; this binary only reads one. */
export async function failWithSchedule(
  store: Pick<IWorkflowStore, 'failWorkflowRun' | 'updateWorkflowRun'>,
  id: string
): Promise<void> {
  await store.failWorkflowRun(id, 'quota');
  await store.updateWorkflowRun(id, { metadata: { scheduled_resume: schedule } });
}
export const eight = <T>(call: (index: number) => Promise<T>): Promise<T[]> =>
  Promise.all(Array.from({ length: 8 }, (_, index) => call(index)));
export const create = (
  store: Pick<IWorkflowStore, 'createWorkflowRun'>,
  input: Partial<Parameters<IWorkflowStore['createWorkflowRun']>[0]> = {}
): Promise<WorkflowRun> =>
  store.createWorkflowRun({ workflow_name: 'conformance', user_message: 'test', ...input });
export async function running(
  store: Pick<IWorkflowStore, 'createWorkflowRun' | 'claimPendingWorkflowRun'>,
  input: Partial<Parameters<IWorkflowStore['createWorkflowRun']>[0]> = {}
): Promise<WorkflowRun> {
  const run = await create(store, input);
  const claimed = await store.claimPendingWorkflowRun(run.id);
  expect(claimed?.status).toBe('running');
  return run;
}
export const types = async (
  store: Pick<IWorkflowStore, 'listWorkflowEvents'>,
  id: string
): Promise<string[]> => (await store.listWorkflowEvents(id)).map(event => event.event_type);
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the store operation to reject');
}

/** An operator's act no run made, for a write that records who did it. */
export const OPERATOR_ACT: ItemAct = {
  via: 'cli',
  by: { declared: 'ana' },
  byProof: null,
  fromRun: null,
};

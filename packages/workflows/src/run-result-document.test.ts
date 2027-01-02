import { expect, test } from 'bun:test';
import { runResultOf } from './run-result-document';
import type { WorkflowRun } from './schemas/workflow-run';

const run: WorkflowRun = {
  origin: null,
  id: 'run-1',
  workflow_name: 'give',
  conversation_id: null,
  parent_conversation_id: null,
  codebase_id: null,
  status: 'running',
  outcome: null,
  completed_outcome: null,
  user_message: '',
  metadata: {},
  active_phase_started_at: null,
  started_at: new Date('2026-11-01T10:00:00.000Z'),
  completed_at: null,
  last_activity_at: null,
  working_path: null,
  user_id: null,
  parent_run_id: null,
  adopted_from_run_id: null,
  output_root: null,
  checkout_baseline: null,
  files_retired_at: null,
  item_id: null,
};

test('an active run reads as running with no result, not as an empty one', () => {
  const read = runResultOf(run, []);
  expect(read.status).toBe('running');
  expect(read.result.kind).toBe('none');
});

test('a completed run whose terminal record does not parse fails the read', () => {
  const completed = { ...run, status: 'completed' as const, completed_at: new Date() };
  const events = [{ event_type: 'workflow_completed', data: { terminal_record: {} } }];
  expect(() => runResultOf(completed, events)).toThrow();
});

test('a run ended by its own cancel node names the node and its reason; a cancel by the operator names none', () => {
  const ended = {
    ...run,
    status: 'cancelled' as const,
    completed_at: new Date(),
    metadata: { cancelled_by_node: { node_id: 'stop', reason: 'nothing to ship' } },
  };
  expect(runResultOf(ended, []).cancelledByNode).toEqual({
    nodeId: 'stop',
    reason: 'nothing to ship',
  });
  const cancelled = { ...run, status: 'cancelled' as const, completed_at: new Date() };
  expect(runResultOf(cancelled, []).cancelledByNode).toBeNull();
});

test('a run a signal stopped names why it stopped; a run with no recorded reason has no such field', () => {
  const stopReason = { reason: 'process_terminated', signal: 'SIGINT' } as const;
  const failed = { ...run, status: 'failed' as const, completed_at: new Date() };
  expect(runResultOf({ ...failed, metadata: { stop_reason: stopReason } }, []).stopReason).toEqual(
    stopReason
  );
  expect(runResultOf(failed, [])).not.toHaveProperty('stopReason');
});

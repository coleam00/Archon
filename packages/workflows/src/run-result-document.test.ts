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
  expect(runResultOf(run, [])).toEqual({
    id: 'run-1',
    workflow: 'give',
    pack: null,
    status: 'running',
    outcome: null,
    startedAt: '2026-11-01T10:00:00.000Z',
    completedAt: null,
    result: { kind: 'none', reason: 'it is running' },
  });
});

test('a completed run whose terminal record does not parse fails the read', () => {
  const completed = { ...run, status: 'completed' as const, completed_at: new Date() };
  const events = [{ event_type: 'workflow_completed', data: { terminal_record: {} } }];
  expect(() => runResultOf(completed, events)).toThrow();
});

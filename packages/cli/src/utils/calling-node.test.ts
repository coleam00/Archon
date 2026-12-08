import { describe, expect, test } from 'bun:test';
import { foregroundCaller } from './calling-node';

describe('foregroundCaller', () => {
  const node = {
    WORKFLOW_ID: 'calling-run',
    ARCHON_NODE_EXECUTION: JSON.stringify({ runId: 'calling-run', path: 'build' }),
  };

  test('a foreground start from a node names the run of that node', () => {
    expect(foregroundCaller(false, node)).toEqual({ callerRunId: 'calling-run' });
  });

  test('a detached start, and a start outside any node, name no caller', () => {
    expect(foregroundCaller(true, node)).toEqual({});
    expect(foregroundCaller(false, {})).toEqual({});
  });

  test('a WORKFLOW_ID the node identity does not confirm is refused', () => {
    expect(() => foregroundCaller(false, { ...node, WORKFLOW_ID: 'another-run' })).toThrow(
      'ARCHON_NODE_EXECUTION does not match WORKFLOW_ID'
    );
  });
});

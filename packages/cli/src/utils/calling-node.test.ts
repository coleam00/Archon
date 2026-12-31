import { describe, expect, test } from 'bun:test';
import { callingRunId } from './calling-node';

describe('callingRunId', () => {
  const node = {
    WORKFLOW_ID: 'calling-run',
    ARCHON_NODE_EXECUTION: JSON.stringify({ runId: 'calling-run', path: 'build' }),
  };

  test('names the run of the calling node, and none outside a node', () => {
    expect(callingRunId(node)).toBe('calling-run');
    expect(callingRunId({})).toBeUndefined();
  });

  test('refuses a WORKFLOW_ID the node identity does not confirm', () => {
    expect(() => callingRunId({ ...node, WORKFLOW_ID: 'another-run' })).toThrow(
      'ARCHON_NODE_EXECUTION does not match WORKFLOW_ID'
    );
  });
});

import { describe, expect, it } from 'bun:test';
import {
  LIVE_WORKFLOW_STATUSES,
  TERMINAL_WORKFLOW_STATUSES,
  workflowRunStatusSchema,
} from './run-status';

describe('LIVE_WORKFLOW_STATUSES', () => {
  it('is the exact complement of TERMINAL_WORKFLOW_STATUSES over workflowRunStatusSchema (#6853)', () => {
    const all = workflowRunStatusSchema.options;
    const liveSet = new Set(LIVE_WORKFLOW_STATUSES);
    const terminalSet = new Set(TERMINAL_WORKFLOW_STATUSES);

    // Disjoint
    for (const status of LIVE_WORKFLOW_STATUSES) {
      expect(terminalSet.has(status)).toBe(false);
    }

    // Exhaustive partition of the schema
    expect(liveSet.size + terminalSet.size).toBe(all.length);
    for (const status of all) {
      expect(liveSet.has(status) || terminalSet.has(status)).toBe(true);
    }
  });

  it('preserves the SQLite partial-index live status order', () => {
    expect(LIVE_WORKFLOW_STATUSES).toEqual(['pending', 'running', 'paused']);
  });
});

import { describe, expect, it } from 'bun:test';
import { LIVE_WORKFLOW_STATUSES, TERMINAL_WORKFLOW_STATUSES } from './run-status';

describe('run status classification', () => {
  it('keeps each status on its side of live and terminal', () => {
    expect(LIVE_WORKFLOW_STATUSES).toEqual(['pending', 'running', 'paused']);
    expect(TERMINAL_WORKFLOW_STATUSES).toEqual(['completed', 'failed', 'cancelled']);
  });
});

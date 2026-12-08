import { describe, expect, it } from 'bun:test';
import {
  isLiveRunStatus,
  isTerminalRunStatus,
  LIVE_WORKFLOW_STATUSES,
  workflowRunStatusSchema,
} from './run-status';

describe('run status classification', () => {
  it('classifies every status as exactly one of live or terminal, agreeing with the live list', () => {
    for (const status of workflowRunStatusSchema.options) {
      expect(isLiveRunStatus(status)).toBe(LIVE_WORKFLOW_STATUSES.includes(status));
      expect(isLiveRunStatus(status)).toBe(!isTerminalRunStatus(status));
    }
  });
});

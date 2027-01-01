import { createTestWorkflowHost } from '../test-support/workflow-command-harness';

import { describe, it, expect, spyOn, mock } from 'bun:test';

import { recordConversationLaunch, type ForegroundLaunch } from './workflow-run-launch';
import { getLog } from './workflow-shared';

describe('recordConversationLaunch — project bind refusal', () => {
  it('warns the operator and still records the user message when bindConversationCheckout returns false', async () => {
    const baseHost = createTestWorkflowHost();
    const addMessage = mock(async () => ({
      id: 'msg-1',
      conversation_id: 'conv-1',
      role: 'user',
      content: 'resume',
      metadata: '{}',
      user_id: null,
      created_at: new Date().toISOString(),
    }));
    const host = {
      ...baseHost,
      records: {
        ...baseHost.records,
        conversations: {
          ...baseHost.records.conversations,
          bindConversationCheckout: mock(async () => false),
        },
        messages: { addMessage },
      },
    };
    const consoleWarn = spyOn(console, 'warn').mockImplementation(() => {});
    const logWarn = spyOn(getLog(), 'warn').mockImplementation(() => {});
    // workflow-harness-home shares a single mockLogger across test files in the same worker.
    logWarn.mockClear();
    try {
      await recordConversationLaunch({
        request: { host, userMessage: 'resume' },
        conversation: { id: 'conv-1' },
        codebase: { id: 'cb-old' },
        workspace: { workingCwd: '/repo/old', isolationEnvId: undefined },
        admission: { cliUser: { kind: 'unidentified' } },
      } as unknown as ForegroundLaunch);

      expect(consoleWarn).toHaveBeenCalledTimes(1);
      expect(String(consoleWarn.mock.calls[0]?.[0])).toContain('conv-1');
      expect(String(consoleWarn.mock.calls[0]?.[0])).toContain("not on this run's project");
      expect(logWarn).toHaveBeenCalledTimes(1);
      expect(addMessage).toHaveBeenCalledTimes(1);
    } finally {
      consoleWarn.mockRestore();
      logWarn.mockRestore();
    }
  });
});

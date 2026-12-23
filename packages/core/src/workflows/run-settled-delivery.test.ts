import { describe, expect, mock, test } from 'bun:test';
import type { IWorkflowPlatform } from '@archon/workflows/deps';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { ResultMessageStore } from './run-result-message';
import { deliverSettled } from './run-settled-delivery';

function makePlatform(publicThreads: boolean) {
  const sendMessage = mock(async (_cid: string, _msg: string) => {});
  const platform: IWorkflowPlatform = {
    sendMessage,
    getStreamingMode: () => 'batch',
    getPlatformType: () => 'test',
    ...(publicThreads ? { capabilities: { publicThreads: true } } : {}),
  };
  return { platform, sendMessage };
}

const run = {
  id: 'run-12345678',
  workflow_name: 'wf',
} as WorkflowRun;

const store = {
  listWorkflowEvents: async () => [],
  getWorkflowRun: async () => null,
  getWorkflowRunStatus: async () => 'failed',
} as unknown as ResultMessageStore;

describe('deliverSettled', () => {
  test.each([
    ['rejected error', () => Promise.reject(new Error('ENOENT /srv/secret/x'))],
    [
      'failed result',
      () =>
        Promise.resolve({
          success: false as const,
          workflowRunId: run.id,
          error: 'ENOENT /srv/secret/x',
        }),
    ],
  ])(
    '%s hides server path on public threads and keeps it on private threads',
    async (_label, makeSettled) => {
      const priv = makePlatform(false);
      await deliverSettled(store, makeSettled(), () => ({
        run,
        destination: { platform: priv.platform, resultConversationId: 'conv-1' },
      })).catch(() => {});
      expect(priv.sendMessage).toHaveBeenCalledTimes(1);
      expect(String(priv.sendMessage.mock.calls[0]?.[1])).toContain('/srv/secret/x');

      const pub = makePlatform(true);
      await deliverSettled(store, makeSettled(), () => ({
        run,
        destination: { platform: pub.platform, resultConversationId: 'conv-1' },
      })).catch(() => {});
      expect(pub.sendMessage).toHaveBeenCalledTimes(1);
      expect(String(pub.sendMessage.mock.calls[0]?.[1])).not.toContain('/srv/secret/x');
    }
  );
});

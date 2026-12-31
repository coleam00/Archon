/**
 * Tests for the CLI chat command
 */
import { describe, test, expect, mock, beforeEach, spyOn } from 'bun:test';
import { tmpdir } from 'node:os';
import type { handleMessage } from '@archon/core';

// Mock handleMessage from @archon/core
const mockHandleMessage = mock<typeof handleMessage>(() => Promise.resolve('answered' as const));

mock.module('@archon/core', () => ({
  handleMessage: mockHandleMessage,
}));

// The follow reads the run's transcript until it ends; here it ends when the test says so.
const mockFollowStartedRun = mock(
  (
    _host: unknown,
    _start: RunStarted,
    _cwd: string,
    _callingRunId: string | undefined,
    _onAdmitted?: (runId: string) => Promise<void>
  ): Promise<number> => Promise.resolve(0)
);
mock.module('./workflow-run-follow', () => ({ followStartedRun: mockFollowStartedRun }));

import type { RunStarted } from '@archon/core/operations/run-start-operation';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { unusedOperatorDeps } from '@archon/core/test/operator-deps';
import { chatCommand } from './chat';
import { CLIAdapter } from '../adapters/cli-adapter';

// No project is registered, so no folder is in one and no name matches.
const host = {
  records: {
    codebases: {
      listCodebaseClaims: async () => [],
      findCodebaseByDefaultCwd: async () => null,
      findCodebaseByPathPrefix: async () => null,
    },
  },
} as unknown as WorkflowHost;
// Any existing folder outside a checkout.
const cwd = tmpdir();
const started: RunStarted = {
  startId: 'run-1',
  receiptId: 'receipt-1',
  workflowName: 'build',
  status: 'admitted',
  runId: 'run-1',
  start: { receiptId: 'receipt-1', outcome: 'matched', bindings: [] },
};

describe('chatCommand', () => {
  beforeEach(() => {
    mockHandleMessage.mockReset();
    mockHandleMessage.mockResolvedValue('answered');
    mockFollowStartedRun.mockReset();
    mockFollowStartedRun.mockResolvedValue(0);
  });

  test('should call handleMessage with a CLIAdapter, unique conversationId, and the message', async () => {
    expect(await chatCommand('Hello, agent!', host, unusedOperatorDeps, cwd)).toBe(0);

    expect(mockHandleMessage).toHaveBeenCalledTimes(1);

    const [adapter, conversationId, message] = mockHandleMessage.mock.calls[0];

    expect(adapter).toBeInstanceOf(CLIAdapter);
    expect(conversationId).toMatch(/^cli-chat-\d+-[a-f0-9]{32}$/);
    expect(message).toBe('Hello, agent!');
    expect(mockFollowStartedRun).not.toHaveBeenCalled();
  });

  test('returns only once the run the message started has ended, with its exit code', async () => {
    const following = Promise.withResolvers<void>();
    const run = Promise.withResolvers<number>();
    mockFollowStartedRun.mockImplementationOnce(() => {
      following.resolve();
      return run.promise;
    });
    mockHandleMessage.mockImplementationOnce(async (_adapter, _id, _message, context) => {
      context.onRunStarted?.(started);
      return 'answered';
    });
    let returned: number | undefined;
    const chat = chatCommand('run the workflow', host, unusedOperatorDeps, cwd).then(code => {
      returned = code;
    });

    await following.promise;
    expect(returned).toBeUndefined();
    expect(mockFollowStartedRun).toHaveBeenCalledWith(
      host,
      started,
      cwd,
      undefined,
      expect.any(Function)
    );
    run.resolve(1);
    await chat;
    expect(returned).toBe(1);
  });

  test('announces the run once admitted with its id and cancel command, before its transcript', async () => {
    const sent = spyOn(CLIAdapter.prototype, 'sendMessage').mockResolvedValue(undefined);
    try {
      mockHandleMessage.mockImplementationOnce(async (_adapter, _id, _message, context) => {
        context.onRunStarted?.({ ...started, status: 'queued' });
        return 'answered';
      });
      mockFollowStartedRun.mockImplementationOnce(
        async (_host, _start, _cwd, _caller, onAdmitted) => {
          // A queued start is announced when the follow sees it admitted.
          expect(sent).not.toHaveBeenCalled();
          await onAdmitted?.('run-1');
          return 0;
        }
      );

      await chatCommand('run the workflow', host, unusedOperatorDeps, cwd);

      const announcement = String(sent.mock.calls[0]?.[1]);
      expect(announcement).toContain('**build**, run `run-1`');
      expect(announcement).toContain('archon workflow cancel --run run-1');
    } finally {
      sent.mockRestore();
    }
  });

  test('exits 1, not its own 2, when a start it followed was refused', async () => {
    mockHandleMessage.mockImplementationOnce(async (_adapter, _id, _message, context) => {
      context.onRunStarted?.(started);
      return 'answered';
    });
    mockFollowStartedRun.mockResolvedValueOnce(2);

    expect(await chatCommand('run the workflow', host, unusedOperatorDeps, cwd)).toBe(1);
  });

  test('refuses a --project that names no project before sending the message', async () => {
    const printed = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await chatCommand('Hello', host, unusedOperatorDeps, cwd, 'nope')).toBe(2);
      expect(String(printed.mock.calls[0]?.[0])).toContain("'nope'");
    } finally {
      printed.mockRestore();
    }
    expect(mockHandleMessage).not.toHaveBeenCalled();
  });

  test('exits 1 when the message failed', async () => {
    mockHandleMessage.mockResolvedValueOnce('failed');

    expect(await chatCommand('will fail', host, unusedOperatorDeps, cwd)).toBe(1);
    expect(mockFollowStartedRun).not.toHaveBeenCalled();
  });

  test('still follows a run a failed message started, and exits 1 though the run succeeded', async () => {
    mockHandleMessage.mockImplementationOnce(async (_adapter, _id, _message, context) => {
      context.onRunStarted?.(started);
      return 'failed';
    });

    expect(await chatCommand('run then fail', host, unusedOperatorDeps, cwd)).toBe(1);
    expect(mockFollowStartedRun).toHaveBeenCalledTimes(1);
  });
});

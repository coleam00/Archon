/**
 * Tests for resolveChatActor — the server-level helper that wraps
 * userDb.findOrCreateUserByPlatformIdentity with a never-throws guarantee.
 *
 * The never-throws contract is load-bearing for Slack/Telegram/Discord
 * message handling: if resolveChatActor ever rethrows, the entire conversation
 * silently stops being processed. Regressions here are catastrophic.
 */
import { mock, describe, test, expect, beforeEach } from 'bun:test';

// Mute the server logger so test output stays readable.
const mockLogger = {
  fatal: mock(() => undefined),
  error: mock(() => undefined),
  warn: mock(() => undefined),
  info: mock(() => undefined),
  debug: mock(() => undefined),
  trace: mock(() => undefined),
  child: mock(function (this: unknown) {
    return this;
  }),
  bindings: mock(() => ({ module: 'server' })),
  isLevelEnabled: mock(() => true),
  level: 'info',
};
mock.module('@archon/paths', () => ({
  createLogger: () => mockLogger,
  // Other paths exports the server might pull in transitively
  logArchonPaths: mock(() => undefined),
  validateAppDefaultsPaths: mock(() => undefined),
  shutdownTelemetry: mock(() => Promise.resolve()),
}));

const findOrCreate = mock(async (_p: string, _id: string, _name?: string) => ({
  id: 'user-uuid',
  display_name: 'Resolved',
  email: null,
  created_at: new Date(),
  updated_at: new Date(),
}));
mock.module('@archon/core/db/users', () => ({
  findUserByPlatformIdentity: mock(async () => null),
  findOrCreateUserByPlatformIdentity: findOrCreate,
}));

import { resolveChatActor } from './chat-host/inbound';

describe('resolveChatActor', () => {
  beforeEach(() => {
    findOrCreate.mockClear();
  });

  test('names the user when resolution succeeds', async () => {
    const sender = { platformUserId: 'U123', displayName: 'Alice' };
    expect(await resolveChatActor('slack', sender)).toEqual({ kind: 'user', userId: 'user-uuid' });
    expect(findOrCreate).toHaveBeenCalledWith('slack', 'U123', 'Alice');
  });

  test('a message without a sender id is unidentified, without calling the DB', async () => {
    expect(await resolveChatActor('slack', { platformUserId: '' })).toEqual({
      kind: 'unidentified',
    });
    expect(findOrCreate).not.toHaveBeenCalled();
  });

  test('a failed lookup never throws and is not an absent sender', async () => {
    const error = new Error('db pool exhausted');
    findOrCreate.mockRejectedValueOnce(error);
    expect(await resolveChatActor('slack', { platformUserId: 'U_FAIL' })).toEqual({
      kind: 'unresolved',
      error,
    });
  });
});

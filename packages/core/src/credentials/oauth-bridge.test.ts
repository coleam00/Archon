// @archon-test-isolated
import { spyOn, mock, describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { createMockLogger } from '../test/mocks/logger';
import { testTimeout } from '@archon/paths/test-utils';
import { createMockQuery } from '../test/mocks/database';
import { postgresDialect } from '../db/adapters/postgres';

const paths = await import('@archon/paths');
const mockLogger = createMockLogger();
mock.module('@archon/paths', () => ({ ...paths, createLogger: () => mockLogger }));

process.env.TOKEN_ENCRYPTION_KEY = 'a'.repeat(64);

// persistProviderOAuth (called on success) writes through the store → mock the DB.
const mockQuery = createMockQuery();
mock.module('../db/connection', () => ({
  pool: { query: mockQuery },
  getDialect: () => postgresDialect,
  getDatabase: () => {
    throw new Error('getDatabase is not used by a credential save');
  },
}));

import type { OAuthLoginCallbacks as Callbacks } from './subscription-oauth';
import { decryptToken, getEncryptionKey } from '../utils/token-crypto';
let loginImpl: (cb: Callbacks) => Promise<Record<string, unknown>>;
const anthropic = {
  usesCallbackServer: true,
  login: (cb: Callbacks) => loginImpl(cb),
};
const copilot = { login: (cb: Callbacks) => loginImpl(cb) };
// The openai (ChatGPT/Codex) provider is manual-paste only: it shows its
// authorize URL, waits for the pasted input and exchanges it.
let exchangeImpl: (pasted: string) => Promise<Record<string, unknown>>;
const openai = {
  login: async (cb: Callbacks) => {
    cb.onAuth({ url: 'https://auth.openai.com/oauth/authorize?mock=1' });
    return exchangeImpl(await cb.onManualCodeInput());
  },
};
mock.module('./oauth-providers', () => ({
  subscriptionOAuthProviderFor: (id: string) =>
    ({ anthropic, 'github-copilot': copilot, openai })[id],
  SUBSCRIPTION_PROVIDERS: new Set(['anthropic', 'openai', 'github-copilot']),
}));

const { startOAuth, pollOAuth, resetOAuthSessionsForTest } = await import('./oauth-bridge');

function tick(ms = 15): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

describe('oauth-bridge', () => {
  beforeEach(() => {
    resetOAuthSessionsForTest();
    mockQuery.mockClear();
    mockLogger.info.mockClear();
    mockLogger.warn.mockClear();
  });

  test("unknown / non-subscription provider → throws before touching the user's session", async () => {
    exchangeImpl = async () => ({ access: 'a', refresh: 'r', expires: 1, id_token: 'idt' });
    const active = await startOAuth('u1', 'openai', 'work');
    await expect(startOAuth('u1', 'openrouter', 'work')).rejects.toThrow(
      /does not support subscription/
    );
    expect(pollOAuth(active.sessionId, 'u1').status).toBe('pending');
  });

  test('an invalid credential name throws before the login starts', async () => {
    let loginStarted = false;
    loginImpl = async () => {
      loginStarted = true;
      return { access: 'a' };
    };
    await expect(startOAuth('u1', 'claude', 'Work Account')).rejects.toThrow(
      /Credential name 'Work Account' is not valid/
    );
    expect(loginStarted).toBe(false);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('manual flow: start returns url, poll(code) unblocks login → connected', async () => {
    let received: string | undefined;
    loginImpl = async cb => {
      cb.onAuth({ url: 'https://auth.example/login' });
      received = await cb.onManualCodeInput!();
      return { access: 'a', refresh: 'r', expires: 1 };
    };
    const start = await startOAuth('u1', 'claude', 'work');
    expect(start.mode).toBe('manual');
    expect(start.url).toBe('https://auth.example/login');
    expect(mockLogger.info.mock.calls).toEqual([
      [
        {
          owner: 'u1',
          provider: 'anthropic',
          name: 'work',
          sessionId: start.sessionId,
          mode: 'manual',
        },
        'oauth_bridge.login_started',
      ],
    ]);

    // First poll submits the pasted code; login() then resolves async.
    expect(pollOAuth(start.sessionId, 'u1', 'CODE123').status).toBe('pending');
    await tick();
    expect(received).toBe('CODE123');
    expect(pollOAuth(start.sessionId, 'u1').status).toBe('connected');
    // Connected → session is dropped (a second poll can't find it).
    expect(pollOAuth(start.sessionId, 'u1').status).toBe('error');
  });

  test('device flow: start returns user-code, poll → connected', async () => {
    loginImpl = async cb => {
      cb.onDeviceCode({ userCode: 'WXYZ', verificationUri: 'https://dev' });
      return { access: 'a', refresh: 'r', expires: 1 };
    };
    const start = await startOAuth('u1', 'copilot', 'work');
    expect(start.mode).toBe('device');
    expect(start.userCode).toBe('WXYZ');
    expect(start.verificationUri).toBe('https://dev');
    expect(mockLogger.info).toHaveBeenCalledWith(
      {
        owner: 'u1',
        provider: 'github-copilot',
        name: 'work',
        sessionId: start.sessionId,
        mode: 'device',
      },
      'oauth_bridge.login_started'
    );
    await tick();
    expect(pollOAuth(start.sessionId, 'u1').status).toBe('connected');
  });

  // #2763: github-copilot asks its enterprise-domain text prompt BEFORE firing
  // onDeviceCode. The prompt must be answered with the blank default instead
  // of awaiting poll(code) — which only resolves in manual/device mode, i.e.
  // never at this point — or login hangs until the session TTL.
  test('copilot pre-device-code text prompt is answered with the blank default', async () => {
    let promptAnswer: string | undefined;
    loginImpl = async cb => {
      promptAnswer = await cb.onPrompt({ type: 'text', message: 'GitHub Enterprise URL/domain' });
      cb.onDeviceCode({ userCode: 'WXYZ', verificationUri: 'https://dev' });
      return { access: 'a', refresh: 'r', expires: 1 };
    };
    const start = await startOAuth('u1', 'copilot', 'work');
    expect(promptAnswer).toBe('');
    expect(start.mode).toBe('device');
    expect(start.userCode).toBe('WXYZ');
    await tick();
    expect(pollOAuth(start.sessionId, 'u1').status).toBe('connected');
  });

  test('login() rejects AFTER start (during the code wait) → poll surfaces error', async () => {
    loginImpl = async cb => {
      cb.onAuth({ url: 'https://auth.example/login' });
      await cb.onManualCodeInput!(); // start returns first; reject only after the code is submitted
      throw new Error('user denied');
    };
    const start = await startOAuth('u1', 'claude', 'work');
    expect(start.mode).toBe('manual');
    pollOAuth(start.sessionId, 'u1', 'CODE'); // submit → login resumes → throws
    await tick();
    const res = pollOAuth(start.sessionId, 'u1');
    expect(res.status).toBe('error');
    expect(res.detail).toContain('user denied');
  });

  describe('a failure carrying credentials', () => {
    const original = process.env.GH_ENTERPRISE_TOKEN;
    afterEach(() => {
      if (original === undefined) delete process.env.GH_ENTERPRISE_TOKEN;
      else process.env.GH_ENTERPRISE_TOKEN = original;
    });

    test('poll surfaces the error with env secrets and URL userinfo redacted', async () => {
      process.env.GH_ENTERPRISE_TOKEN = 'entsecret123';
      loginImpl = async cb => {
        cb.onAuth({ url: 'https://auth.example/login' });
        await cb.onManualCodeInput!();
        throw new Error('failed with entsecret123 and ghs_ABCDEF https://tok@github.com/o/r.git');
      };
      const start = await startOAuth('u1', 'claude', 'work');
      pollOAuth(start.sessionId, 'u1', 'CODE');
      await tick();
      const res = pollOAuth(start.sessionId, 'u1');
      expect(res.status).toBe('error');
      expect(res.detail).toBe(
        'failed with [REDACTED] and [REDACTED] https://***@github.com/o/r.git'
      );
    });

    test('the login_failed warning is written without the secrets in its message or stack', async () => {
      process.env.GH_ENTERPRISE_TOKEN = 'entsecret123';
      loginImpl = async cb => {
        cb.onAuth({ url: 'https://auth.example/login' });
        await cb.onManualCodeInput!();
        throw new Error('failed with entsecret123 and ghs_ABCDEF');
      };
      const start = await startOAuth('u1', 'claude', 'work');
      pollOAuth(start.sessionId, 'u1', 'CODE');
      await tick();
      const warning = mockLogger.warn.mock.calls.find(
        call => call[1] === 'oauth_bridge.login_failed'
      );
      expect(warning).toBeDefined();
      // The bridge hands the error to the logger, which owns redaction: replay the exact
      // warning through the real logger and read the line it writes. It is replayed at `fatal`
      // so the test's log level cannot hide it; redaction does not depend on the level.
      const lines: string[] = [];
      const previous = paths.setLogSink(line => lines.push(line));
      try {
        paths.rootLogger.child({ module: 'oauth-bridge' }).fatal(...(warning as [object, string]));
      } finally {
        paths.setLogSink(previous);
      }
      const { err } = JSON.parse(lines[0]) as { err: { message: string; stack: string } };
      expect(err.message).toBe('failed with [REDACTED] and [REDACTED]');
      expect(err.stack).toContain('failed with [REDACTED] and [REDACTED]');
      for (const secret of ['entsecret123', 'ghs_ABCDEF']) expect(lines[0]).not.toContain(secret);
    });
  });

  test("a different user's poll cannot resolve someone else's session", async () => {
    loginImpl = async cb => {
      cb.onAuth({ url: 'https://x' });
      await cb.onManualCodeInput!();
      return { access: 'a' };
    };
    const start = await startOAuth('alice', 'claude', 'work');
    expect(pollOAuth(start.sessionId, 'mallory').status).toBe('error');
  });

  test('login() rejects before any callback → startOAuth throws (I1, no silent url-less window)', async () => {
    loginImpl = async () => {
      throw new Error('boom early');
    };
    await expect(startOAuth('u1', 'claude', 'work')).rejects.toThrow(/boom early/);
  });

  test('a new login for the same user aborts the prior session (I3)', async () => {
    loginImpl = async cb => {
      cb.onAuth({ url: 'https://x' });
      await cb.onManualCodeInput!();
      return { access: 'a' };
    };
    const first = await startOAuth('u1', 'claude', 'work');
    const second = await startOAuth('u1', 'claude', 'work');
    expect(first.sessionId).not.toBe(second.sessionId);
    expect(mockLogger.info).toHaveBeenCalledWith(
      {
        owner: 'u1',
        provider: 'anthropic',
        sessionId: first.sessionId,
        reason: 'superseded-same-owner',
      },
      'oauth_bridge.login_aborted'
    );
    expect(pollOAuth(first.sessionId, 'u1').status).toBe('error'); // prior session dropped
  });

  for (const trigger of ['poll', 'start'] as const) {
    test(`expiry found by ${trigger} logs the expired session`, async () => {
      const start = await startOAuth('alice', 'openai', 'work');
      const now = Date.now();
      const clock = spyOn(Date, 'now').mockReturnValue(now + start.expiresIn * 1000 + 1);
      try {
        if (trigger === 'poll') {
          expect(pollOAuth(start.sessionId, 'alice')).toEqual({
            status: 'error',
            detail: 'Login session not found or expired.',
          });
        } else {
          await startOAuth('bob', 'openai', 'work');
        }
        expect(mockLogger.info).toHaveBeenCalledWith(
          { owner: 'alice', provider: 'openai', sessionId: start.sessionId, reason: 'expired' },
          'oauth_bridge.login_aborted'
        );
      } finally {
        clock.mockRestore();
      }
    });
  }

  for (const outcome of ['connected', 'failed'] as const) {
    for (const trigger of ['expiry', 'supersede'] as const) {
      test(`a ${outcome} session dropped by ${trigger} is not logged as aborted`, async () => {
        let finish!: () => void;
        const gate = new Promise<void>(resolve => {
          finish = resolve;
        });
        loginImpl = async cb => {
          cb.onDeviceCode({ userCode: 'WXYZ', verificationUri: 'https://dev' });
          await gate;
          if (outcome === 'failed') throw new Error('denied');
          return { access: 'a', refresh: 'r', expires: 1 };
        };
        const start = await startOAuth('u1', 'copilot', 'work');
        finish();
        await tick();
        if (trigger === 'expiry') {
          const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + start.expiresIn * 1000 + 1);
          try {
            pollOAuth(start.sessionId, 'u1');
          } finally {
            clock.mockRestore();
          }
        } else {
          await startOAuth('u1', 'copilot', 'work');
        }
        expect(
          mockLogger.info.mock.calls.filter(call => call[1] === 'oauth_bridge.login_aborted')
        ).toEqual([]);
      });
    }
  }

  test('test reset stays quiet', async () => {
    await startOAuth('u1', 'openai', 'work');
    mockLogger.info.mockClear();
    resetOAuthSessionsForTest();
    expect(mockLogger.info).not.toHaveBeenCalled();
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  test('lifecycle logs contain only safe fields even when a device login ignores cancellation', async () => {
    let finish!: () => void;
    const gate = new Promise<void>(resolve => {
      finish = resolve;
    });
    loginImpl = async cb => {
      cb.onDeviceCode({
        userCode: 'SECRET-CODE',
        verificationUri: 'https://secret.example/authorize',
      });
      await gate;
      return { access: 'SECRET-ACCESS', refresh: 'SECRET-REFRESH', id_token: 'SECRET-ID-TOKEN' };
    };
    const start = await startOAuth('alice', 'copilot', 'work');
    const next = startOAuth('alice', 'copilot', 'work');
    expect(mockLogger.info.mock.calls.slice(0, 2)).toEqual([
      [
        {
          owner: 'alice',
          provider: 'github-copilot',
          name: 'work',
          sessionId: start.sessionId,
          mode: 'device',
        },
        'oauth_bridge.login_started',
      ],
      [
        {
          owner: 'alice',
          provider: 'github-copilot',
          sessionId: start.sessionId,
          reason: 'superseded-same-owner',
        },
        'oauth_bridge.login_aborted',
      ],
    ]);
    finish();
    await next;
    await tick();
    expect(JSON.stringify(mockLogger.info.mock.calls)).not.toContain('SECRET');
    expect(JSON.stringify(mockLogger.info.mock.calls)).not.toContain('https://');
  });

  // ---- #1963: abandoned logins must not wedge the fixed callback port ----

  test("a callback-server vendor start supersedes another user's abandoned session (#1963)", async () => {
    let serversClosed = 0;
    loginImpl = async cb => {
      cb.onAuth({ url: 'https://x' });
      try {
        await cb.onManualCodeInput!();
      } finally {
        serversClosed++;
      }
      return { access: 'a' };
    };
    // alice starts an anthropic login and abandons it (no poll, no code).
    const a = await startOAuth('alice', 'claude', 'work');
    // bob's anthropic login must not 500 on the held port: it cancels alice's
    // flow (releasing the server) and proceeds.
    const b = await startOAuth('bob', 'claude', 'work');
    expect(serversClosed).toBe(1);
    expect(mockLogger.info).toHaveBeenCalledWith(
      {
        owner: 'alice',
        provider: 'anthropic',
        sessionId: a.sessionId,
        reason: 'superseded-port-conflict',
        initiatedBy: 'bob',
      },
      'oauth_bridge.login_aborted'
    );
    // S2: the superseded user's poll detail is user-visible in the console
    // retry UX — pin the exact message.
    const supersededPoll = pollOAuth(a.sessionId, 'alice');
    expect(supersededPoll.status).toBe('error');
    expect(supersededPoll.detail).toBe('Login session not found or expired.');
    // bob's flow still completes end-to-end.
    pollOAuth(b.sessionId, 'bob', 'CODE');
    await tick();
    expect(pollOAuth(b.sessionId, 'bob').status).toBe('connected');
  });

  test('an abort AFTER the code was submitted → the credential persists exactly once (S1)', async () => {
    // abortSession claims rejecting an already-resolved deferred is a no-op;
    // pin that a post-submit supersede can neither lose nor double-persist.
    loginImpl = async cb => {
      cb.onAuth({ url: 'https://x' });
      const code = await cb.onManualCodeInput!();
      return { access: `a-${code}`, refresh: 'r', expires: 1 };
    };
    const start = await startOAuth('u1', 'claude', 'work');
    mockQuery.mockClear();
    pollOAuth(start.sessionId, 'u1', 'CODE'); // resolves the deferred
    const next = startOAuth('u1', 'claude', 'work'); // the supersede races the in-flight login
    await tick();
    await next;
    // persistProviderOAuth → saveCredential → exactly one INSERT.
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const sql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sql).toContain('INSERT INTO remote_agent_credentials');
  });

  test('superseded while start is still awaiting the first signal → start throws, not a url-less 200 (S4)', async () => {
    // First login never signals onAuth; it unblocks only when the supersede
    // rejects the manual-code deferred.
    loginImpl = async cb => {
      await cb.onManualCodeInput!();
      return { access: 'a' };
    };
    const first = startOAuth('u1', 'claude', 'work');
    expect(mockLogger.info).toHaveBeenCalledWith(
      {
        owner: 'u1',
        provider: 'anthropic',
        name: 'work',
        sessionId: expect.any(String),
        mode: 'pending',
      },
      'oauth_bridge.login_started'
    );
    await tick(1); // let the first session register
    loginImpl = async cb => {
      cb.onAuth({ url: 'https://second' });
      await cb.onManualCodeInput!();
      return { access: 'a' };
    };
    const second = await startOAuth('u1', 'claude', 'work');
    expect(second.url).toBe('https://second');
    await expect(first).rejects.toThrow(/superseded/i);
    expect(
      mockLogger.info.mock.calls.filter(call => call[1] === 'oauth_bridge.login_started')
    ).toHaveLength(2);
    expect(
      mockLogger.info.mock.calls.filter(call => call[1] === 'oauth_bridge.login_aborted')
    ).toHaveLength(1);
  });

  test('device-flow logins (no callback server) for different users coexist', async () => {
    let resolveFirst!: () => void;
    const firstGate = new Promise<void>(r => {
      resolveFirst = r;
    });
    loginImpl = async cb => {
      cb.onDeviceCode({ userCode: 'AAAA', verificationUri: 'https://dev' });
      await firstGate;
      return { access: 'a' };
    };
    const a = await startOAuth('alice', 'copilot', 'work');
    loginImpl = async cb => {
      cb.onDeviceCode({ userCode: 'BBBB', verificationUri: 'https://dev' });
      return { access: 'b' };
    };
    const b = await startOAuth('bob', 'copilot', 'work');
    // alice's pending device login was NOT superseded by bob's.
    expect(pollOAuth(a.sessionId, 'alice').status).toBe('pending');
    resolveFirst();
    await tick();
    expect(pollOAuth(a.sessionId, 'alice').status).toBe('connected');
    expect(pollOAuth(b.sessionId, 'bob').status).toBe('connected');
  });

  test(
    'a login impl that ignores the cancel entirely cannot permanently break later starts (#1963 regression)',
    async () => {
      // Worst case: login neither honors the abort signal nor consumes the
      // manual-code deferred, and never settles. The bridge waits a bounded
      // settle window, then proceeds with the new login.
      loginImpl = async cb => {
        cb.onAuth({ url: 'https://wedged' });
        await new Promise<never>(() => {}); // never settles
        return {};
      };
      const first = await startOAuth('u1', 'claude', 'work');
      expect(first.url).toBe('https://wedged');

      let received: string | undefined;
      loginImpl = async cb => {
        cb.onAuth({ url: 'https://fresh' });
        received = await cb.onManualCodeInput!();
        return { access: 'a', refresh: 'r', expires: 1 };
      };
      const second = await startOAuth('u2', 'claude', 'work');
      expect(second.url).toBe('https://fresh');
      pollOAuth(second.sessionId, 'u2', 'CODE');
      await tick();
      expect(received).toBe('CODE');
      expect(pollOAuth(second.sessionId, 'u2').status).toBe('connected');
    },
    testTimeout(10000)
  );

  // ---- #1924: openai (ChatGPT/Codex) logs in by manual paste ----

  test('openai manual flow: start returns the authorize URL, poll(code) exchanges → connected', async () => {
    let pasted: string | undefined;
    exchangeImpl = async input => {
      pasted = input;
      return { access: 'at', refresh: 'rt', expires: 9, accountId: 'acct-1', id_token: 'idt' };
    };
    const start = await startOAuth('u1', 'openai', 'work');
    expect(start.mode).toBe('manual');
    expect(start.url).toBe('https://auth.openai.com/oauth/authorize?mock=1');

    expect(pollOAuth(start.sessionId, 'u1', 'AUTHCODE').status).toBe('pending');
    await tick();
    expect(pasted).toBe('AUTHCODE');
    expect(pollOAuth(start.sessionId, 'u1').status).toBe('connected');
    // The stored blob is the provider's credential, field for field: Codex
    // delivery and an older binary's refresh need id_token and accountId.
    const insert = mockQuery.mock.calls.find(call => String(call[0]).includes('INSERT'));
    const params = insert?.[1] as unknown[] | undefined;
    expect(JSON.parse(decryptToken(String(params?.[4]), getEncryptionKey()))).toEqual({
      access: 'at',
      refresh: 'rt',
      expires: 9,
      accountId: 'acct-1',
      id_token: 'idt',
    });
  });

  test("legacy 'codex' id runs the openai flow (gate lifted, #1924)", async () => {
    exchangeImpl = async () => ({ access: 'a', refresh: 'r', expires: 1, id_token: 'idt' });
    const start = await startOAuth('u1', 'codex', 'work');
    expect(start.mode).toBe('manual');
    expect(start.url).toContain('auth.openai.com');
  });

  test('openai flow: exchange failure surfaces via poll', async () => {
    exchangeImpl = async () => {
      throw new Error('OpenAI token failed (HTTP 400).');
    };
    const start = await startOAuth('u1', 'openai', 'work');
    pollOAuth(start.sessionId, 'u1', 'BADCODE');
    await tick();
    const res = pollOAuth(start.sessionId, 'u1');
    expect(res.status).toBe('error');
    expect(res.detail).toContain('HTTP 400');
  });

  test('a second openai login for the same user supersedes the first (S1)', async () => {
    exchangeImpl = async () => ({ access: 'a', refresh: 'r', expires: 1, id_token: 'idt' });
    const first = await startOAuth('u1', 'openai', 'work');
    const second = await startOAuth('u1', 'openai', 'work');
    expect(first.sessionId).not.toBe(second.sessionId);
    expect(pollOAuth(first.sessionId, 'u1').status).toBe('error'); // dropped
  });
});

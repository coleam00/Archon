import { describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { createMockLogger } from '../test/mocks/logger';

const log = createMockLogger();
const paths = await import('@archon/paths');
mock.module('@archon/paths', () => ({
  ...paths,
  createLogger: mock(() => log),
}));

import { createFakeAppServer } from '../test/codex-app-server-fake';
import { CodexProvider } from './provider';
import type { Spawner } from './app-server';
import * as pluginProcess from '@archon/paths/plugin-process';

const trackTempRoot = trackTempRoots();
const account = {
  type: 'chatgpt',
  email: 'fixture@example.test',
  planType: 'pro',
  workspaceName: null,
} as const;

function loginFixture() {
  const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'codex-recheck-')));
  const path = join(home, 'auth.json');
  const original = JSON.stringify({ refresh_token: 'fixture-old-refresh-token' });
  writeFileSync(path, original);
  return { path, original, env: { CODEX_HOME: home, CODEX_API_KEY: '' } };
}

function expectRefreshes(
  server: ReturnType<typeof createFakeAppServer>,
  refreshTokens: readonly boolean[]
) {
  expect(server.processes).toHaveLength(refreshTokens.length);
  expect(server.processes.map(process => process.requests[1]?.params.refreshToken)).toEqual([
    ...refreshTokens,
  ]);
  for (const process of server.processes) {
    // An empty read asks Codex whether it stores a login, never for the token itself.
    const authStatus = process.requests.find(request => request.method === 'getAuthStatus');
    expect(process.methods).toEqual(
      authStatus ? ['initialize', 'account/read', 'getAuthStatus'] : ['initialize', 'account/read']
    );
    if (authStatus) {
      expect(authStatus.params).toEqual({ includeToken: false, refreshToken: false });
    }
    expect(process.stdinEnded).toBe(true);
    expect(process.env).toEqual(server.processes[0]?.env);
    expect(process.binary).toBe(server.processes[0]?.binary);
  }
}

describe('Codex native login recheck', () => {
  test.each([
    { attempt: 1, script: { account } },
    { attempt: 1, script: { account: null } },
    { attempt: 1, script: { account: null, requiresOpenaiAuth: false } },
    { attempt: 1, script: { accountResponse: 'invalid' } },
    { attempt: 2, script: { account } },
    { attempt: 3, script: { account } },
  ])(
    'cleanup failure in account process $attempt fails the check for $script',
    async ({ attempt, script }) => {
      const originalPlatform = process.platform;
      const stop = spyOn(pluginProcess, 'terminateTree').mockRejectedValue(
        new Error('credential cleanup refused')
      );
      const server = createFakeAppServer(() =>
        server.processes.length + 1 === attempt ? script : { account: null }
      );
      const spawner: Spawner = (command, args, options) => {
        Object.defineProperty(process, 'platform', { value: 'linux' });
        const child = server(command, args, options);
        if (server.processes.length === attempt) {
          Object.defineProperty(child, 'pid', { value: 2_147_483_647 });
        }
        return child;
      };
      try {
        expect(
          await new CodexProvider(spawner, 1).checkCredential({
            env: loginFixture().env,
            signal: AbortSignal.timeout(1000),
          })
        ).toMatchObject({
          state: 'check_failed',
          source: 'native',
          evidence: expect.stringContaining('credential cleanup refused'),
        });
        expectRefreshes(server, [false, true, false].slice(0, attempt));
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
        stop.mockRestore();
      }
    }
  );

  for (const attempt of [1, 2, 3]) {
    test.each([
      { name: 'code 1', script: { stdinCloseExitCode: 1 } },
      { name: 'signal SIGTERM', script: { ignoreStdinClose: true } },
    ])(
      'process exit $name after account response in attempt ' + attempt,
      async ({ name, script }) => {
        const server = createFakeAppServer(() =>
          server.processes.length + 1 === attempt ? { account, ...script } : { account: null }
        );
        expect(
          await new CodexProvider(server, 1).checkCredential({
            env: loginFixture().env,
            signal: AbortSignal.timeout(1000),
          })
        ).toMatchObject({
          state: 'check_failed',
          source: 'native',
          evidence: expect.stringContaining(name),
        });
        expectRefreshes(server, [false, true, false].slice(0, attempt));
      }
    );

    // The requests an empty read sends, in order; a rejection ends the process at its own.
    const sent = ['initialize', 'account/read', 'getAuthStatus'] as const;
    for (const method of sent) {
      test.each([{ cleanupFails: false }, { cleanupFails: true }])(
        method + ' rejection in attempt ' + attempt + ' with cleanup failure $cleanupFails',
        async ({ cleanupFails }) => {
          const originalPlatform = process.platform;
          const secret = 'fixture-rpc-cleanup-secret';
          const stop = spyOn(pluginProcess, 'terminateTree').mockImplementation(async () => {
            if (cleanupFails) throw new Error(`cleanup refused ${secret}`);
          });
          const server = createFakeAppServer(() =>
            server.processes.length + 1 === attempt
              ? { errors: { [method]: { code: -32603, message: `RPC refused ${secret}` } } }
              : { account: null }
          );
          const spawner: Spawner = (command, args, options) => {
            Object.defineProperty(process, 'platform', { value: 'linux' });
            const child = server(command, args, options);
            if (server.processes.length === attempt) {
              Object.defineProperty(child, 'pid', { value: 2_147_483_647 });
            }
            return child;
          };
          try {
            const status = await new CodexProvider(spawner, 1).checkCredential({
              env: { ...loginFixture().env, TEST_SECRET: secret },
              signal: AbortSignal.timeout(1000),
            });
            if (status.state !== 'check_failed') throw new Error('Expected check_failed');
            expect(status.source).toBe('native');
            expect(status.evidence).toContain('RPC refused [REDACTED]');
            expect(status.evidence).not.toContain(secret);
            if (cleanupFails) expect(status.evidence).toContain('cleanup refused [REDACTED]');
            expect(server.processes).toHaveLength(attempt);
            expect(server.processes.at(-1)?.methods).toEqual(
              sent.slice(0, sent.indexOf(method) + 1)
            );
            expect(server.processes.every(process => process.stdinEnded)).toBe(true);
            expect(stop).toHaveBeenCalledTimes(1);
          } finally {
            Object.defineProperty(process, 'platform', { value: originalPlatform });
            stop.mockRestore();
          }
        }
      );
    }
  }

  test('a fresh plain read recovers a login another process saved during the forced refresh', async () => {
    log.info.mockClear();
    const fixture = loginFixture();
    const refreshed = JSON.stringify({ refresh_token: 'fixture-new-refresh-token' });
    const loaded: string[] = [];
    const server = createFakeAppServer(() => {
      const login = readFileSync(fixture.path, 'utf8');
      loaded.push(login);
      return {
        account: login === refreshed ? account : null,
        deferAccountRead: answer => {
          if (loaded.length === 2) {
            writeFileSync(fixture.path, refreshed);
          }
          answer();
        },
      };
    });
    expect(
      await new CodexProvider(server, 1).checkCredential({
        env: fixture.env,
        signal: AbortSignal.timeout(1000),
      })
    ).toEqual({ state: 'usable', source: 'native' });
    expect(loaded).toEqual([fixture.original, fixture.original, refreshed]);
    expect(readFileSync(fixture.path, 'utf8')).toBe(refreshed);
    expectRefreshes(server, [false, true, false]);
    expect(JSON.stringify(log.info.mock.calls)).not.toContain(account.email);
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('fixture-old-refresh-token');
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('fixture-new-refresh-token');
  });

  test('a stored login that three reads cannot refresh is unusable and left unchanged', async () => {
    const fixture = loginFixture();
    const loaded: string[] = [];
    const server = createFakeAppServer(() => {
      loaded.push(readFileSync(fixture.path, 'utf8'));
      return { account: null };
    });
    log.info.mockClear();
    expect(
      await new CodexProvider(server, 1).checkCredential({
        env: fixture.env,
        signal: AbortSignal.timeout(1000),
      })
    ).toMatchObject({ state: 'unusable', evidence: expect.stringContaining('codex login') });
    expectRefreshes(server, [false, true, false]);
    expect(loaded).toEqual([fixture.original, fixture.original, fixture.original]);
    expect(readFileSync(fixture.path, 'utf8')).toBe(fixture.original);
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('fixture-old-refresh-token');
  });

  test('no stored login is not connected after one read, without a refresh', async () => {
    const server = createFakeAppServer(() => ({ account: null, authMethod: null }));
    expect(
      await new CodexProvider(server, 1).checkCredential({
        env: { CODEX_API_KEY: '' },
        signal: AbortSignal.timeout(1000),
      })
    ).toEqual({ state: 'not_connected', source: 'native' });
    expectRefreshes(server, [false]);
    expect(server.processes[0]?.methods).toContain('getAuthStatus');
  });

  test('a malformed getAuthStatus answer is check_failed without its token', async () => {
    const token = 'fixture-codex-auth-token';
    const server = createFakeAppServer(() => ({
      account: null,
      authStatusResponse: { authMethod: 42, authToken: token, requiresOpenaiAuth: true },
    }));
    const status = await new CodexProvider(server, 1).checkCredential({
      env: { CODEX_API_KEY: '' },
      signal: AbortSignal.timeout(1000),
    });
    expect(status).toMatchObject({ state: 'check_failed', source: 'native' });
    expect(JSON.stringify(status)).not.toContain(token);
    expectRefreshes(server, [false]);
  });

  for (const { attempt, state, script } of [
    { attempt: 1, state: 'unusable', script: { account: null } },
    { attempt: 2, state: 'usable', script: { account } },
    { attempt: 3, state: 'usable', script: { account } },
  ]) {
    test(`abort during process ${attempt} shutdown overrides ${state} before exit`, async () => {
      log.info.mockClear();
      const controller = new AbortController();
      const shuttingDown = Promise.withResolvers<void>();
      const terminated = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      let spawned = 0;
      const server = createFakeAppServer(() =>
        ++spawned === attempt ? { ...script, ignoreStdinClose: true } : { account: null }
      );
      const spawner: Spawner = (command, args, options) => {
        const child = server(command, args, options);
        if (spawned === attempt) {
          child.stdin.once('finish', () => shuttingDown.resolve());
          child.once('close', () => closed.resolve());
          child.kill = () => {
            terminated.resolve();
            return true;
          };
        }
        return child;
      };
      const check = new CodexProvider(spawner, 1).checkCredential({
        env: { CODEX_API_KEY: '' },
        signal: controller.signal,
      });
      try {
        await shuttingDown.promise;
        controller.abort(new Error('cancelled during shutdown'));
        const result = await Promise.race([
          check,
          new Promise<'still waiting'>(resolve => setImmediate(() => resolve('still waiting'))),
        ]);
        expect(result).toMatchObject({
          state: 'check_failed',
          evidence: 'cancelled during shutdown',
        });
        expectRefreshes(server, [false, true, false].slice(0, attempt));
        expect(log.info).not.toHaveBeenCalled();
        await terminated.promise;
      } finally {
        server.processes.at(-1)?.exit(0);
        await closed.promise;
        await check;
      }
    });
  }
});

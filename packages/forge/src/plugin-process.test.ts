import { describe, expect, test } from 'bun:test';
import { processHasExited, removeTempTree } from '@archon/paths/test-utils';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pluginProcessEnv, runPluginProcess } from './plugin-process';

const fixture = join(import.meta.dir, 'fixtures', 'test-plugin.ts');
const candidate = (mode: string) => ({
  command: process.execPath,
  args: [fixture, '--mode', mode],
});

/**
 * An unreaped Linux zombie already reads as exited. On Windows a process that is ending still
 * answers to its PID for a moment, so wait up to 3 s; one the stop missed never exits at all.
 */
async function expectExited(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 120 && !processHasExited(pid); attempt++) await Bun.sleep(25);
  expect(processHasExited(pid)).toBe(true);
}

describe('forge plugin process', () => {
  test('captures Unicode JSON and exposes only the selected credential', async () => {
    const result = await runPluginProcess(candidate('structured-error'), ['op', 'resolve'], {
      env: { ...process.env, UNRELATED_SECRET: 'never-visible' },
      token: 'sëcret-value',
      stdin: JSON.stringify({
        operationId: 'op-1',
        op: 'resolve',
        remote: 'ssh://forge.example/a/b',
      }),
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('réfusé');
    const environment = await runPluginProcess(candidate('environment'), [], {
      env: { ...process.env, UNRELATED_SECRET: 'must-not-leak', TEST_FORGE_TOKEN: 'source-token' },
      token: 'selected-token',
    });
    expect(JSON.parse(environment.stdout)).toEqual({
      unrelated: null,
      token: 'present',
      original: null,
    });
  });

  test('masks the forge token in a reply but not a secret-named env value of the caller', async () => {
    // SORT_KEY is named like a credential; its value in a branch name must survive the reply.
    // Set in process.env too: that is the env display redaction scans.
    const saved = process.env.SORT_KEY;
    process.env.SORT_KEY = 'abc';
    try {
      const result = await runPluginProcess(candidate('echo-head'), ['op', 'resolve'], {
        env: { ...process.env, SORT_KEY: 'abc' },
        token: 'forge-token-12345',
      });
      expect(JSON.parse(result.stdout)).toEqual({ head: 'abc-feature', token: '[REDACTED]' });
    } finally {
      if (saved === undefined) delete process.env.SORT_KEY;
      else process.env.SORT_KEY = saved;
    }
  });

  test('redacts a token and URL userinfo from failed process diagnostics', async () => {
    const result = await runPluginProcess(candidate('token-error'), ['op', 'resolve'], {
      env: process.env,
      token: 'token-"that-must-not-leak',
      stdin: JSON.stringify({ operationId: 'op-1', op: 'resolve', remote: null }),
    });
    expect(result.exitCode).toBe(7);
    expect(result.stderr).toContain('[REDACTED]');
    expect(result.stderr).not.toContain('that-must-not-leak');
    expect(result.stderr).toContain('forge.example/a/b');
    expect(result.stderr).not.toContain('url-secret');
  });

  test('masks the password of the known remote where it is echoed apart from it', async () => {
    const remote = 'https://plugin-user:echoed-secret@forge.example/a/b';
    const result = await runPluginProcess(candidate('remote-error'), ['op', 'resolve'], {
      env: process.env,
      remote,
      stdin: JSON.stringify({ operationId: 'op-1', op: 'resolve', remote }),
    });
    expect(result.exitCode).toBe(7);
    expect(result.stderr).toContain('refused');
    expect(result.stderr).not.toContain('echoed-secret');
  });

  test('bounds output and terminates timed out process groups', async () => {
    const large = await runPluginProcess(candidate('large'), ['op', 'resolve'], {
      env: process.env,
      maxOutputBytes: 100,
    });
    expect(large.outputExceeded).toBe(true);

    const hung = await runPluginProcess(candidate('hang'), ['op', 'resolve'], {
      env: process.env,
      timeoutMs: 50,
    });
    expect(hung.timedOut).toBe(true);
  });

  test('returns the answer of a plugin that exits and ends the child it left holding its output', async () => {
    const result = await runPluginProcess(candidate('leaves-child'), ['op', 'resolve'], {
      env: process.env,
    });
    expect(result).toMatchObject({ exitCode: 3, timedOut: false, outputExceeded: false });
    await expectExited(Number(result.stdout));
  });

  test('terminates descendants on timeout', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'archon-forge-process-'));
    const pidFile = join(directory, 'child.pid');
    try {
      const result = await runPluginProcess(
        {
          command: process.execPath,
          args: [fixture, '--mode', 'hang-child', '--pid-file', pidFile],
        },
        ['op', 'resolve'],
        { env: process.env, timeoutMs: process.platform === 'win32' ? 1000 : 300 }
      );
      expect(result.timedOut).toBe(true);
      await expectExited(Number(await readFile(pidFile, 'utf8')));
    } finally {
      await removeTempTree(directory);
    }
  });
});

test.each(['plugin.cmd', 'plugin.bat'])('refuses shell shim %s without execution', async name => {
  const result = await runPluginProcess({ command: join(tmpdir(), name), args: [] }, ['metadata'], {
    env: process.env,
  });
  expect(result.spawnError).toContain('.cmd or .bat');
  expect(result.exitCode).toBeNull();
});

test('excludes the GitHub origin and ambient credentials from generic plugin environments', () => {
  expect(
    pluginProcessEnv(
      {
        GITHUB_URL: 'http://ghes.example.test:8080',
        GH_TOKEN: 'ambient-token',
        GITHUB_TOKEN: 'other-token',
        UNRELATED_SECRET: 'private',
      },
      'selected-token'
    )
  ).toEqual({
    ARCHON_FORGE_TOKEN: 'selected-token',
  });
});

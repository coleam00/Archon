import { describe, expect, test } from 'bun:test';
import { removeTempTree } from '@archon/paths/test-utils';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pluginProcessEnv, runPluginProcess } from './plugin-process';

const fixture = join(import.meta.dir, 'fixtures', 'test-plugin.ts');
const candidate = (mode: string) => ({
  command: process.execPath,
  args: [fixture, '--mode', mode],
});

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
    // A workflow input `key` reaches a script as INPUTS_KEY; its value in a branch name must
    // survive the reply. Set in process.env too: that is the env the old redaction scanned.
    const saved = process.env.INPUTS_KEY;
    process.env.INPUTS_KEY = 'abc';
    try {
      const result = await runPluginProcess(candidate('echo-head'), ['op', 'resolve'], {
        env: { ...process.env, INPUTS_KEY: 'abc' },
        token: 'forge-token-12345',
      });
      expect(JSON.parse(result.stdout)).toEqual({ head: 'abc-feature', token: '[REDACTED]' });
    } finally {
      if (saved === undefined) delete process.env.INPUTS_KEY;
      else process.env.INPUTS_KEY = saved;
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
      const pid = Number(await readFile(pidFile, 'utf8'));
      // A killed descendant stays visible until the OS finishes with it: Windows
      // TerminateProcess returns before the process is gone, and a Linux zombie lingers
      // until init reaps it. Both depend on the scheduler, so wait up to 3 s for the exit
      // (inside the 5 s default budget); a descendant the kill missed never exits at all.
      const alive = (): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
          throw error;
        }
      };
      for (let attempt = 0; attempt < 120 && alive(); attempt++) await Bun.sleep(25);
      expect(alive()).toBe(false);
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

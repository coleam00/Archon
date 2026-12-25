import { describe, expect, it, mock } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GH_DOTCOM_TOKEN_KEYS,
  GH_ENTERPRISE_TOKEN_KEYS,
  GIT_CREDENTIAL_ENV_KEY,
  GIT_CREDENTIAL_PORT_ENV,
  GITHUB_APP_CREDENTIAL_KEYS,
} from '@archon/paths/github-token-env';
import { removeTempTree, testTimeout } from '@archon/paths/test-utils';
import { bunTestCommand, bunTestEnv } from './bun-test-command';

const repoRoot = join(import.meta.dir, '..');

describe('a bun test process never inherits the operator database', () => {
  it(
    'work left running after cleanup reopens neither the inherited home nor the inherited DATABASE_URL',
    async () => {
      // Stand in for the operator's ~/.archon and PostgreSQL: what a test process would
      // inherit from the shell. The Docker signals are what a test run inside the Archon
      // container inherits; getArchonHome() would let them override ARCHON_HOME.
      const operatorHome = mkdtempSync(join(tmpdir(), 'archon-operator-home-'));
      try {
        const child = Bun.spawn(
          bunTestCommand([join(import.meta.dir, 'fixtures', 'late-db-reopen.fixture.ts')]),
          {
            cwd: join(repoRoot, 'packages', 'core'),
            env: bunTestEnv({
              ...process.env,
              ARCHON_HOME: operatorHome,
              DATABASE_URL: `postgresql://operator@/archon?host=${join(operatorHome, 'no-socket')}`,
              ARCHON_DOCKER: 'true',
              WORKSPACE_PATH: '/workspace',
            }),
            stdout: 'pipe',
            stderr: 'pipe',
          }
        );
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expect({ code, stderr }).toMatchObject({ code: 0 });
        const report = stdout.split('\n').find(line => line.includes('lateDbPath'));
        expect(report).toBeDefined();
        const { lateDbPath, lateDbUrl, lateHome, lateEnvHome } = JSON.parse(report ?? '{}') as {
          lateDbPath: string;
          lateDbUrl: string;
          lateHome: string;
          lateEnvHome: string;
        };
        expect(lateDbUrl).toBe('');
        expect(lateHome).toBe(lateEnvHome);
        expect(lateDbPath.startsWith(operatorHome)).toBe(false);
        expect(existsSync(join(operatorHome, 'archon.db'))).toBe(false);
      } finally {
        await removeTempTree(operatorHome);
      }
    },
    testTimeout(30_000)
  );
});

describe('a bun test process never reads the operator git config', () => {
  it(
    'gives git a private global config and no automatic maintenance, whatever the shell exports',
    async () => {
      const operatorRoot = mkdtempSync(join(tmpdir(), 'archon-operator-gitconfig-'));
      const operatorConfig = join(operatorRoot, '.gitconfig');
      let privateConfig = '';
      try {
        const child = Bun.spawn(
          bunTestCommand([join(import.meta.dir, 'fixtures', 'git-global-config.fixture.ts')]),
          {
            cwd: join(repoRoot, 'packages', 'core'),
            env: bunTestEnv({ ...process.env, GIT_CONFIG_GLOBAL: operatorConfig }),
            stdout: 'pipe',
            stderr: 'pipe',
          }
        );
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expect({ code, stderr }).toMatchObject({ code: 0 });
        const report = stdout.split('\n').find(line => line.includes('gitGlobalConfig'));
        expect(report).toBeDefined();
        const { gitGlobalConfig, maintenanceAuto } = JSON.parse(report ?? '{}') as {
          gitGlobalConfig: string;
          maintenanceAuto: string;
        };
        expect(gitGlobalConfig).not.toBe(operatorConfig);
        expect(maintenanceAuto).toBe('false');
        expect(existsSync(operatorConfig)).toBe(false);
        privateConfig = gitGlobalConfig;
      } finally {
        await removeTempTree(operatorRoot);
        // The child's exit does not run its cleanup hook under `bun test`.
        if (privateConfig) rmSync(privateConfig, { force: true });
      }
    },
    testTimeout(30_000)
  );
});

describe("a bun test process never inherits a node's git credential helper", () => {
  it(
    'git in a test process sees no inherited credential helper and keeps maintenance off',
    async () => {
      // The child gets a plain env, not bunTestEnv, so only the preload can clear it. What an
      // Archon node's shell carries: a helper reset, then the run's helper, and the engine's
      // git credential with the source's port. CI exports none of them, so only this test
      // fails when the preload stops replacing them.
      const child = Bun.spawn(
        bunTestCommand([join(import.meta.dir, 'fixtures', 'git-credential-helper.fixture.ts')]),
        {
          cwd: join(repoRoot, 'packages', 'core'),
          env: {
            ...process.env,
            GIT_CONFIG_PARAMETERS:
              "'credential.https://github.com.helper=' 'credential.https://github.com.helper=!echo node-helper'",
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'credential.helper',
            GIT_CONFIG_VALUE_0: '!echo count-helper',
            [GIT_CREDENTIAL_ENV_KEY]: 'engine.node',
            [GIT_CREDENTIAL_PORT_ENV]: '3090',
          },
          stdout: 'pipe',
          stderr: 'pipe',
        }
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ code, stderr }).toMatchObject({ code: 0 });
      const report = stdout.split('\n').find(line => line.includes('credentialConfig'));
      expect(report).toBeDefined();
      const { credentialConfig, maintenanceAuto, engineGitCredential } = JSON.parse(
        report ?? '{}'
      ) as {
        credentialConfig: string;
        maintenanceAuto: string;
        engineGitCredential: Record<string, string | null>;
      };
      // Both channels are git's `command` scope. The operator's own config files (and the
      // config Apple's git builds in) may name helpers; those are not the node's.
      expect(credentialConfig.split('\n').filter(line => line.startsWith('command\t'))).toEqual([]);
      expect(maintenanceAuto).toBe('false');
      // Set, engineGitEnv would probe the checkout's helper config before every engine git call.
      expect(engineGitCredential).toEqual({
        [GIT_CREDENTIAL_ENV_KEY]: '',
        [GIT_CREDENTIAL_PORT_ENV]: '',
      });
    },
    testTimeout(30_000)
  );
});

describe('a bun test process never observes the operator webhook sources', () => {
  it(
    'starts with no sources file, whatever the shell exports',
    async () => {
      // The sources file an operator's shell, or the Archon node a suite runs in, names.
      // CI never sets it, so only this test fails when the preload stops resetting it.
      const operatorSources = join(tmpdir(), 'archon-operator-sources.json');
      const child = Bun.spawn(
        bunTestCommand([join(import.meta.dir, 'fixtures', 'webhook-sources.fixture.ts')]),
        {
          cwd: join(repoRoot, 'packages', 'cli'),
          env: bunTestEnv({ ...process.env, ARCHON_WEBHOOK_SOURCES: operatorSources }),
          stdout: 'pipe',
          stderr: 'pipe',
        }
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ code, stderr }).toMatchObject({ code: 0 });
      const report = stdout.split('\n').find(line => line.includes('webhookSources'));
      expect(report).toBeDefined();
      expect(JSON.parse(report ?? '{}')).toEqual({ webhookSources: '' });
    },
    testTimeout(30_000)
  );
});

describe('a bun test process never inherits the operator GitHub credentials', () => {
  const keys = [
    ...GITHUB_APP_CREDENTIAL_KEYS,
    ...GH_DOTCOM_TOKEN_KEYS,
    ...GH_ENTERPRISE_TOKEN_KEYS,
  ];
  const withoutKeys = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !(keys as readonly string[]).includes(key))
  );
  // The child gets a plain env, not bunTestEnv, so only the preload can blank the keys. CI
  // exports no GitHub credentials, so only this test fails when the preload stops blanking them.
  it.each([
    {
      source: 'the shell exports them',
      env: { ...withoutKeys, ...Object.fromEntries(keys.map(key => [key, 'operator-value'])) },
      envFile: false,
    },
    // A root .env reaches a test process the same way: Bun loads it before the preload runs.
    { source: 'a .env Bun loads sets them', env: withoutKeys, envFile: true },
  ])(
    'starts with every GitHub App and PAT key blank when $source',
    async ({ env, envFile }) => {
      const dir = mkdtempSync(join(tmpdir(), 'archon-operator-dotenv-'));
      try {
        const file = join(dir, '.env');
        writeFileSync(file, keys.map(key => `${key}=operator-value\n`).join(''));
        const [bun, ...testArgs] = bunTestCommand([
          join(import.meta.dir, 'fixtures', 'github-credentials.fixture.ts'),
        ]);
        const child = Bun.spawn(
          envFile ? [bun, `--env-file=${file}`, ...testArgs] : [bun, ...testArgs],
          { cwd: join(repoRoot, 'packages', 'cli'), env, stdout: 'pipe', stderr: 'pipe' }
        );
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expect({ code, stderr }).toMatchObject({ code: 0 });
        const report = stdout.split('\n').find(line => line.includes('githubCredentials'));
        expect(report).toBeDefined();
        expect(JSON.parse(report ?? '{}')).toEqual({
          githubCredentials: Object.fromEntries(keys.map(key => [key, ''])),
        });
      } finally {
        await removeTempTree(dir);
      }
    },
    testTimeout(30_000)
  );
});

describe('a bun test process never inherits a parent Claude Code session', () => {
  it(
    'starts with the session markers blank and the auth keys kept',
    async () => {
      // Set here because this process's own preload already blanked the inherited ones. CI never
      // sets them, so only this test fails there when the preload stops blanking them.
      const child = Bun.spawn(
        bunTestCommand([join(import.meta.dir, 'fixtures', 'claude-session-markers.fixture.ts')]),
        {
          cwd: join(repoRoot, 'packages', 'providers'),
          env: bunTestEnv({
            ...process.env,
            CLAUDECODE: '1',
            CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
            CLAUDE_CODE_OAUTH_TOKEN: 'operator-token',
          }),
          stdout: 'pipe',
          stderr: 'pipe',
        }
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ code, stderr }).toMatchObject({ code: 0 });
      const report = stdout.split('\n').find(line => line.includes('claudeSessionMarkers'));
      expect(report).toBeDefined();
      expect(JSON.parse(report ?? '{}')).toEqual({
        claudeSessionMarkers: {
          CLAUDECODE: '',
          CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '',
          CLAUDE_CODE_OAUTH_TOKEN: 'operator-token',
        },
      });
    },
    testTimeout(30_000)
  );
});

describe('no process of a test run flushes a file handle', () => {
  // On a closed handle the real sync() rejects with EBADF; the skipped one resolves.
  it('skips the flush in the test process, also after mock.restore()', async () => {
    mock.restore();
    const handle = await open(import.meta.path, 'r');
    await handle.close();
    expect(await handle.sync()).toBeUndefined();
  });

  it(
    'skips the flush in a Bun child',
    () => {
      const probe = `
      const handle = await require('node:fs/promises').open(process.execPath, 'r');
      await handle.close();
      await handle.sync();
      console.log('flush skipped');
    `;
      const child = Bun.spawnSync([process.execPath, '-e', probe]);
      expect({ code: child.exitCode, stderr: child.stderr.toString() }).toEqual({
        code: 0,
        stderr: '',
      });
      expect(child.stdout.toString().trim()).toBe('flush skipped');
    },
    testTimeout(30_000)
  );
});

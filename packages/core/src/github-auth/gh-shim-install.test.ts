// @archon-test-isolated
/**
 * Runs `gh` the way a workflow bash node does: the environment comes from the
 * engine's GitHub seam, the shim is the installed script, the token comes from
 * a real loopback server, and a fake `gh` reports the token it received.
 */
import { GIT_CREDENTIAL_PORT_ENV } from '@archon/paths/github-token-env';
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdir, mkdtemp, writeFile, unlink, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveBashPath } from '@archon/git';
import { trackTempRoots } from '@archon/paths/test-utils';
import { resolveWorkflowGithubEnvironment } from '@archon/workflows/run-credential-env';
import { runSubprocess } from '@archon/workflows/subprocess';
import { installGitHubCliShim } from './gh-shim-install';

const trackTempRoot = trackTempRoots();

/** A run credential as the helper forwards it; the server checks it, not the helper. */
const CREDENTIAL = `0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b.${'a'.repeat(64)}`;

describe.skipIf(process.platform === 'win32')('gh shim in a workflow run', () => {
  let root: string;
  let fakeBin: string;
  let previous: Record<string, string | undefined>;
  let requests: unknown[];
  let respond: () => Response;
  let server: ReturnType<typeof Bun.serve>;

  beforeEach(async () => {
    previous = {
      ARCHON_HOME: process.env.ARCHON_HOME,
      [GIT_CREDENTIAL_PORT_ENV]: process.env[GIT_CREDENTIAL_PORT_ENV],
      GITHUB_URL: process.env.GITHUB_URL,
    };
    delete process.env.GITHUB_URL;
    root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-gh-shim-')));
    process.env.ARCHON_HOME = join(root, 'home');
    fakeBin = join(root, 'real-bin');
    await mkdir(fakeBin);
    await writeFile(
      join(fakeBin, 'gh'),
      '#!/bin/sh\nprintf \'%s|%s|%s\' "$GH_TOKEN" "$GITHUB_TOKEN" "$*"\n[ -z "$GH_ENTERPRISE_TOKEN" ] || printf \'|%s|%s\' "$GH_ENTERPRISE_TOKEN" "$GITHUB_ENTERPRISE_TOKEN"\n',
      {
        mode: 0o755,
      }
    );
    requests = [];
    respond = (): Response => Response.json({ token: 'ghs_fresh' });
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        requests.push({ path: new URL(request.url).pathname, body: await request.json() });
        return respond();
      },
    });
    process.env[GIT_CREDENTIAL_PORT_ENV] = String(server.port);
  });

  afterEach(() => {
    server.stop(true);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function runGh(
    command: string,
    path = `${fakeBin}:${process.env.PATH ?? ''}`,
    repositoryUrl = 'https://github.com/acme/demo'
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const environment = await resolveWorkflowGithubEnvironment(
      {
        store: {
          getCodebase: async () => ({
            id: 'codebase-1',
            name: 'acme/demo',
            repository_url: repositoryUrl,
            default_cwd: root,
            storage_key: null,
            kind: 'repo' as const,
          }),
        },
        githubApp: () => ({
          resolveInstallationToken: async () => 'ghs_expired_dispatch',
          installCliShim: installGitHubCliShim,
          installCredentialHelper: () => '/archon/bin/git-credential-archon',
        }),
      },
      'codebase-1',
      undefined,
      { envVars: { PATH: path, ARCHON_GIT_CREDENTIAL: CREDENTIAL } },
      { unselectedGitHubGit: 'inherit' }
    );
    try {
      const { stdout, stderr } = await runSubprocess(
        { kind: 'host' },
        resolveBashPath(),
        ['-c', command],
        {
          cwd: root,
          timeout: 30_000,
          env: environment.envVars ?? {},
          protectedEnvKeys: environment.protectedEnvKeys,
          retention: { standalone: true },
        }
      );
      return { exitCode: 0, stdout, stderr };
    } catch (err) {
      const failure = err as { code: number; stdout: string; stderr: string };
      return { exitCode: failure.code, stdout: failure.stdout, stderr: failure.stderr };
    }
  }

  test('a gh call after the dispatch token expired runs with a fresh installation token', async () => {
    const { exitCode, stdout } = await runGh('gh pr checks 7');
    expect(exitCode).toBe(0);
    expect(stdout).toBe('ghs_fresh|ghs_fresh|pr checks 7');
    expect(requests).toEqual([
      {
        path: '/git-credential',
        body: { protocol: 'https', host: 'github.com', path: 'acme/demo', credential: CREDENTIAL },
      },
    ]);
  });

  test.each([true, false])(
    'App credential request without a real gh (refresh succeeds: %s)',
    async succeeds => {
      await unlink(join(fakeBin, 'gh'));
      for (const tool of ['bash', 'dirname', 'sed', 'curl', 'wc']) {
        const executable = Bun.which(tool);
        if (!executable) throw new Error(`Missing test tool: ${tool}`);
        await symlink(executable, join(fakeBin, tool));
      }
      if (!succeeds) respond = () => Response.json({});
      const { exitCode, stdout, stderr } = await runGh(
        'gh auth token --hostname github.com',
        fakeBin
      );
      expect(exitCode, stderr).toBe(succeeds ? 0 : 1);
      expect(stdout).toBe(succeeds ? 'ghs_fresh\n' : '');
      if (!succeeds) expect(stderr).toContain('cannot refresh the GitHub App token');
      expect(requests).toEqual([
        {
          path: '/git-credential',
          body: {
            protocol: 'https',
            host: 'github.com',
            path: 'acme/demo',
            credential: CREDENTIAL,
          },
        },
      ]);
    }
  );

  test('on an Enterprise Server, gh gets the fresh token in the Enterprise keys and asks for that host', async () => {
    process.env.GITHUB_URL = 'https://github.example.com:8443';
    const fresh = await runGh(
      'gh pr checks 7',
      undefined,
      'https://github.example.com:8443/acme/demo.git'
    );
    expect(fresh.exitCode, fresh.stderr).toBe(0);
    expect(fresh.stdout).toBe('ghs_fresh|ghs_fresh|pr checks 7|ghs_fresh|ghs_fresh');
    const token = await runGh(
      'gh auth token --hostname github.example.com',
      undefined,
      'https://github.example.com:8443/acme/demo.git'
    );
    expect(token.stdout).toBe('ghs_fresh\n');
    expect(requests).toEqual(
      Array(2).fill({
        path: '/git-credential',
        body: {
          protocol: 'https',
          host: 'github.example.com:8443',
          path: 'acme/demo',
          credential: CREDENTIAL,
        },
      })
    );
  });

  test('a token a step sets itself passes through unchanged', async () => {
    const { stdout } = await runGh('GH_TOKEN=gho_step gh api user');
    expect(stdout).toBe('gho_step|ghs_expired_dispatch|api user');
    expect(requests).toEqual([]);
  });

  test('fails loudly without running gh when the server returns no token', async () => {
    respond = (): Response => new Response('not found', { status: 404 });
    const { exitCode, stdout, stderr } = await runGh('gh pr checks 7');
    expect(exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('git-credential-archon: server returned no token');
    expect(stderr).toContain('gh (archon shim): cannot refresh the GitHub App token');
    expect(stderr).not.toContain('ghs_');
  });
});

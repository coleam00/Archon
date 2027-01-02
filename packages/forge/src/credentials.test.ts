import {
  GIT_CREDENTIAL_ENV_KEY,
  GIT_CREDENTIAL_PORT_ENV,
  GITHUB_APP_REPO_ENV,
  GITHUB_APP_URL_ENV,
} from '@archon/paths/github-token-env';
import { beforeAll, afterAll, afterEach, expect, test as bunTest } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactCredentialValues } from '@archon/paths/credential-redaction';
import { removeTempTree, skipCompiledBinaryTests } from '@archon/paths/test-utils';
import { dispatchForge, type GitHubAppForHost } from './dispatch';

const skip = skipCompiledBinaryTests();
const test = bunTest.skipIf(skip);
let root: string;
let executable: string;
beforeAll(() => {
  if (skip) return;
  root = mkdtempSync(join(tmpdir(), 'forge-credentials-'));
  executable = join(root, process.platform === 'win32' ? 'gh.exe' : 'gh');
  const build = Bun.spawnSync(
    [
      process.execPath,
      'build',
      '--compile',
      join(import.meta.dir, 'fixtures/credential-plugin.ts'),
      '--outfile',
      executable,
    ],
    { stdout: 'pipe', stderr: 'pipe' }
  );
  if (build.exitCode !== 0) throw new Error(build.stderr.toString());
}, 60_000);
afterAll(async () => {
  if (!skip) await removeTempTree(root);
});

async function read(
  env: NodeJS.ProcessEnv,
  expected: string,
  mode = 'ok',
  tokenEnv?: string,
  path = root,
  metadataTokens = ['GITHUB_TOKEN', 'GH_TOKEN'],
  host = 'github.com',
  pathKey = 'PATH',
  appRefreshInCredentialEnv?: boolean,
  githubApp?: GitHubAppForHost
) {
  writeFileSync(join(root, 'expected'), expected);
  writeFileSync(join(root, 'token-env'), JSON.stringify(metadataTokens));
  writeFileSync(join(root, 'mode'), mode);
  writeFileSync(join(root, 'calls'), '');
  return dispatchForge(
    {
      operationId: 'credential-read',
      op: 'pr.view',
      selector: {
        kind: 'head',
        repo: { host, path: 'coleam00/Archon' },
        headRepo: { host, path: 'coleam00/Archon' },
        head: 'archon-forge-check',
      },
    },
    {
      config: {
        plugins: [{ plugin: 'github', command: executable, token_env: tokenEnv }],
        hosts: host === 'github.com' ? {} : { [host]: 'github' },
        scanPath: false,
      },
      env: {
        [pathKey]: path,
        HOME: root,
        GH_CONFIG_DIR: root,
      },
      credentialEnv: env,
      appRefreshInCredentialEnv,
      githubApp,
    }
  );
}

test.each([
  [{ GH_TOKEN: 'gh-secret', GITHUB_TOKEN: 'github-secret' }, 'gh-secret', 'GH_TOKEN'],
  [{ GH_TOKEN: 'gh-secret' }, 'gh-secret', 'GH_TOKEN'],
  [{ GITHUB_TOKEN: 'github-secret' }, 'github-secret', 'GITHUB_TOKEN'],
  [{}, 'cli-secret', 'gh auth token'],
])('selects the first available GitHub source: %j', async (env, token, source) => {
  const result = await read(env, token);
  expect(result.response.ok).toBe(true);
  expect(result).toHaveProperty('credentialSource', source);
  const calls = readFileSync(join(root, 'calls'), 'utf8');
  expect(calls).toBe(
    source === 'gh auth token' ? '["auth","token","--hostname","github.com"]\n' : ''
  );
  // A selected token is masked from here on, also where no caller passes it.
  expect(redactCredentialValues(`saw ${token}`)).toBe('saw [REDACTED]');
});

test.each(['error', 'empty'])('reports a failing gh source (%s)', async mode => {
  const result = await read({}, 'unused', mode);
  expect(result.response).toMatchObject({
    ok: false,
    error: {
      kind: 'process_failed',
      message: expect.stringContaining('gh auth token'),
    },
  });
});

test('an explicitly empty credential refuses instead of borrowing the host login', async () => {
  const result = await read({ GH_TOKEN: '', GITHUB_TOKEN: '' }, 'unused');
  expect(result.response).toMatchObject({ ok: false, error: { kind: 'no_credential' } });
  expect(readFileSync(join(root, 'calls'), 'utf8')).toBe('');
});

test('finds gh through a Path-only env, as a Windows Task Scheduler start has', async () => {
  const result = await read({}, 'cli-secret', 'ok', undefined, root, undefined, undefined, 'Path');
  expect(result.response.ok).toBe(true);
  expect(result).toHaveProperty('credentialSource', 'gh auth token');
});

test('reports absent sources when gh is not installed', async () => {
  const result = await read({}, 'unused', 'ok', undefined, join(root, 'missing-bin'));
  expect(result.response).toMatchObject({ ok: false, error: { kind: 'no_credential' } });
  expect(readFileSync(join(root, 'calls'), 'utf8')).toBe('');
});

test('does not try another source when the selected environment token is rejected', async () => {
  const result = await read(
    { GH_TOKEN: 'invalid', GITHUB_TOKEN: 'github-secret' },
    'github-secret'
  );
  expect(result.response.ok).toBe(false);
  expect(result).toHaveProperty('credentialSource', 'GH_TOKEN');
  expect(readFileSync(join(root, 'calls'), 'utf8')).toBe('');
});

test('an explicit token_env selects only that credential', async () => {
  const present = await read(
    { COMPANY_TOKEN: 'company-secret', GH_TOKEN: 'other' },
    'company-secret',
    'ok',
    'COMPANY_TOKEN'
  );
  expect(present.response.ok).toBe(true);
  expect(present).toHaveProperty('credentialSource', 'COMPANY_TOKEN');
  const missing = await read({ GH_TOKEN: 'other' }, 'unused', 'ok', 'COMPANY_TOKEN');
  expect(missing.response).toMatchObject({ ok: false, error: { kind: 'no_credential' } });
  expect(readFileSync(join(root, 'calls'), 'utf8')).toBe('');
});

test.each(['github.com', 'ghe.company.test'])(
  'honors custom metadata credentials without borrowing a host login on %s',
  async host => {
    const present = await read(
      { COMPANY_TOKEN: 'company-secret', GH_TOKEN: 'other' },
      'company-secret',
      'ok',
      undefined,
      root,
      ['COMPANY_TOKEN'],
      host
    );
    expect(present.response.ok).toBe(true);
    expect(present.credentialSource).toBe('COMPANY_TOKEN');
    const absent = await read({}, 'unused', 'ok', undefined, root, ['COMPANY_TOKEN'], host);
    expect(absent.response).toMatchObject({ ok: false, error: { kind: 'no_credential' } });
    expect(readFileSync(join(root, 'calls'), 'utf8')).toBe('');
  }
);

test('redacts a CLI token echoed by the plugin from responses and audit', async () => {
  const result = await read({}, 'leak');
  expect(result.response).toMatchObject({
    ok: false,
    error: {
      kind: 'process_failed',
      message: expect.stringContaining('[REDACTED]'),
    },
  });
  expect(JSON.stringify(result)).not.toContain('cli-secret');
});

/**
 * A stand-in for Archon's git credential source, the env a run that acts as the App has for it,
 * and what it was asked. Its run has the reach of `acme/factory`.
 */
function appSource(url: string, answer: () => Response) {
  const asked: unknown[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async request => {
      asked.push(await request.json());
      return answer();
    },
  });
  sources.push(server);
  const env = {
    GH_TOKEN: 'ghs_expired',
    GITHUB_TOKEN: 'ghs_expired',
    [GITHUB_APP_REPO_ENV]: 'acme/factory',
    [GITHUB_APP_URL_ENV]: url,
    [GIT_CREDENTIAL_PORT_ENV]: String(server.port),
    [GIT_CREDENTIAL_ENV_KEY]: 'run.secret',
  };
  return { env, asked };
}
const sources: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of sources.splice(0)) void server.stop(true);
});

/** A read in an App run where no `gh` is on PATH, as on Windows and in a Codex agent's shell. */
const readInAppRun = (env: NodeJS.ProcessEnv, expected: string, host?: string) =>
  read(env, expected, 'ok', undefined, join(root, 'missing-bin'), undefined, host, undefined, true);

test.each([
  ['github.com', 'https://github.com', 'github.com'],
  ['github.example.com', 'https://github.example.com:8443', 'github.example.com:8443'],
])(
  'an App run with an expired token and no gh gets a fresh one for the repository of the call on %s',
  async (host, url, asks) => {
    const { env, asked } = appSource(url, () => Response.json({ token: 'ghs_fresh' }));
    const result = await readInAppRun(env, 'ghs_fresh', host);
    expect(result.response).toMatchObject({ ok: true });
    expect(asked).toEqual([
      {
        protocol: 'https',
        host: asks,
        path: 'coleam00/Archon',
        project: 'acme/factory',
        credential: 'run.secret',
      },
    ]);
  }
);

test('a repository outside the reach is refused, and the plugin never gets the token from the start', async () => {
  const { env } = appSource('https://github.com', () =>
    Response.json(
      { error: 'credential refused', refused: 'outside_reach', project: 'acme/factory' },
      { status: 403 }
    )
  );
  // The plugin would accept the start's token, so only a call that never reaches it fails.
  const result = await readInAppRun(env, 'ghs_expired');
  expect(result.response).toMatchObject({
    ok: false,
    error: { kind: 'process_failed', message: expect.stringContaining('tokenRepositories') },
  });
});

test('personal tokens and credential scrubs never ask for an App token or the host login', async () => {
  const { env, asked } = appSource('https://github.com', () =>
    Response.json({ token: 'ghs_fresh' })
  );
  const personal = await readInAppRun({ ...env, GH_TOKEN: 'ghp_personal' }, 'ghp_personal');
  expect(personal.response.ok).toBe(true);
  expect(personal.credentialSource).toBe('GH_TOKEN');
  const scrubbed = await readInAppRun({ ...env, GH_TOKEN: '', GITHUB_TOKEN: '' }, 'unused');
  expect(scrubbed.response).toMatchObject({ ok: false, error: { kind: 'no_credential' } });
  expect(asked).toEqual([]);
  expect(readFileSync(join(root, 'calls'), 'utf8')).toBe('');
});

/** A read on a host whose App serves `github.com`, and the repositories the App was used for. */
async function readWithApp(
  mode: string,
  {
    env = {},
    tokenEnv,
    path,
    served = 'github.com',
  }: { env?: NodeJS.ProcessEnv; tokenEnv?: string; path?: string; served?: string } = {}
) {
  const used: string[] = [];
  const app: GitHubAppForHost = host =>
    host === served
      ? {
          source: 'GitHub App test-app',
          withToken: async (repo, call) => {
            used.push(repo.path);
            return { response: await call('app-secret') };
          },
        }
      : undefined;
  const expected = mode === 'ok' ? 'cli-secret' : 'app-secret';
  const result = await read(
    env,
    expected,
    mode,
    tokenEnv,
    path,
    undefined,
    undefined,
    undefined,
    undefined,
    app
  );
  return { result, used };
}

test('with no gh login, or no gh, the GitHub App is used and named', async () => {
  const cases = [
    await readWithApp('no-login'),
    await readWithApp('no-login', { path: join(root, 'missing-bin') }),
  ];
  for (const { result, used } of cases) {
    expect(result.response.ok).toBe(true);
    expect(result.credentialSource).toBe('GitHub App test-app');
    expect(used).toEqual(['coleam00/Archon']);
  }
});

test('a working gh login keeps its identity beside an App', async () => {
  const { result, used } = await readWithApp('ok');
  expect(result.credentialSource).toBe('gh auth token');
  expect(used).toEqual([]);
});

test.each([
  ['a login that fails', 'error', {}, 'process_failed'],
  ['a login state gh cannot read', 'unreadable', {}, 'process_failed'],
  ['a host the App does not serve', 'no-login', { served: 'ghe.test' }, 'process_failed'],
  ['an emptied token', 'no-login', { env: { GH_TOKEN: '' } }, 'no_credential'],
  ['a missing token_env', 'no-login', { tokenEnv: 'COMPANY_TOKEN' }, 'no_credential'],
])('the App does not stand in for %s', async (_case, mode, options, kind) => {
  const { result, used } = await readWithApp(mode, options);
  expect(result.response).toMatchObject({ ok: false, error: { kind } });
  expect(used).toEqual([]);
});

test('resolve never consults a logged-out gh login', async () => {
  writeFileSync(join(root, 'token-env'), JSON.stringify(['GITHUB_TOKEN', 'GH_TOKEN']));
  writeFileSync(join(root, 'mode'), 'error');
  writeFileSync(join(root, 'calls'), '');
  const result = await dispatchForge(
    { operationId: 'resolve', op: 'resolve', remote: 'https://github.com/coleam00/Archon.git' },
    {
      config: { plugins: [{ plugin: 'github', command: executable }], scanPath: false },
      env: { PATH: root, HOME: root, GH_CONFIG_DIR: root },
      credentialEnv: {},
    }
  );
  expect(result.response).toMatchObject({
    ok: true,
    result: { op: 'resolve', value: { kind: 'resolved' } },
  });
  expect(readFileSync(join(root, 'calls'), 'utf8')).toBe('');
});

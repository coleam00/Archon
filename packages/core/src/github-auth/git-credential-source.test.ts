// @archon-test-isolated
import { describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as paths from '@archon/paths';
import { GIT_CREDENTIAL_ENV_KEY, GIT_CREDENTIAL_PORT_ENV } from '@archon/paths/github-token-env';
import { trackTempRoots } from '@archon/paths/test-utils';
import { parseGitHubHost } from '@archon/git';
import {
  type GitHubTokenProject,
  formatGitCredential,
  hashGitCredentialSecret,
  newGitCredential,
} from '@archon/workflows/run-git-credential-binding';
import { createMockLogger } from '../test/mocks/logger';

const log = createMockLogger();
mock.module('@archon/paths', () => ({ ...paths, createLogger: () => log }));

const { createGitHubAppAuthProvider } = await import('./auth');
const { OutsideTokenReachError } = await import('./errors');
const { holdTurnGitCredential } = await import('./turn-git-credentials');
const { createGitCredentialHandler, parseGitCredentialPath, startGitCredentialSource } =
  await import('./git-credential-source');
type GitCredentialRun = import('./git-credential-source').GitCredentialRun;
type GitCredentialTurn = import('./git-credential-source').GitCredentialTurn;
type GitCredentialRunStore = import('./git-credential-source').GitCredentialRunStore;

/** A store that holds no runs: the engine credential never reads one. */
const noRuns: GitCredentialRunStore = {
  getWorkflowRun: async () => null,
  getCodebase: async () => null,
};

const RUN_ID = '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
const engine = newGitCredential('engine');
const run = newGitCredential(RUN_ID);
const turn = newGitCredential(`turn-${RUN_ID}`);
const factory = { kind: 'repository' as const, owner: 'acme', repo: 'factory' };

function serve(
  webUrl = 'https://github.com',
  runRow: GitCredentialRun | null = null,
  turnRow: GitCredentialTurn | null = null
) {
  const host = parseGitHubHost(webUrl);
  if (!host) throw new Error('bad fixture host');
  const getProjectToken = mock(
    async (project: GitHubTokenProject, requested: { owner: string; repo: string }) => {
      const name = project.kind === 'folder' ? project.slug : project.repo;
      if (requested.repo === 'outside') {
        const key = project.kind === 'folder' ? `_folder/${project.slug}` : 'acme/factory';
        throw new OutsideTokenReachError(key, 'acme/outside');
      }
      return `ghs_${name}_${requested.repo}`;
    }
  );
  const readRun = mock(async (_runId: string) => runRow);
  const handle = createGitCredentialHandler({
    getProjectToken,
    github: host,
    readRun,
    readTurn: async () => turnRow,
    engineCredentialHash: hashGitCredentialSecret(engine.secret),
  });
  const ask = (body: Record<string, unknown>) => handle(post(body));
  return { ask, handle, getProjectToken, readRun };
}

const post = (body: Record<string, unknown>, path = '/git-credential') =>
  new Request(`http://127.0.0.1${path}`, { method: 'POST', body: JSON.stringify(body) });

const runRow = (status: string, metadata: Record<string, unknown> = {}): GitCredentialRun => ({
  status,
  metadata: { git_credential_sha256: hashGitCredentialSecret(run.secret), ...metadata },
  project: factory,
});

const request = (path: string, credential?: string) => ({
  protocol: 'https',
  host: 'github.com',
  path,
  ...(credential === undefined ? {} : { credential }),
});

describe('git credential source', () => {
  test('answers for the configured Enterprise host and refuses every other host', async () => {
    const { ask, getProjectToken } = serve('https://github.example.com:8443');
    const credential = formatGitCredential(engine);
    const answered = await ask({
      protocol: 'https',
      host: 'GitHub.example.com:8443',
      path: 'acme/demo.git',
      credential,
    });
    expect(answered.status).toBe(200);
    expect(await answered.json()).toEqual({ token: 'ghs_demo_demo' });

    for (const [protocol, host] of [
      ['https', 'github.com'],
      ['https', 'github.example.com'],
      ['http', 'github.example.com:8443'],
      ['https', 'evil.example.com:8443'],
    ]) {
      expect((await ask({ protocol, host, path: 'acme/demo', credential })).status).toBe(400);
    }
    // A request without a protocol is refused rather than assumed to be https.
    expect(
      (await ask({ host: 'github.example.com:8443', path: 'acme/demo', credential })).status
    ).toBe(400);
    expect(getProjectToken).toHaveBeenCalledTimes(1);
  });

  test("the engine's credential reaches the requested repository's own project", async () => {
    const { ask, getProjectToken } = serve();
    const answered = await ask(request('acme/demo', formatGitCredential(engine)));
    expect(await answered.json()).toEqual({ token: 'ghs_demo_demo' });
    expect(getProjectToken).toHaveBeenCalledWith(
      { kind: 'repository', owner: 'acme', repo: 'demo' },
      { owner: 'acme', repo: 'demo' }
    );
  });

  test("a running run's credential reaches only its own project's repositories", async () => {
    const { ask, getProjectToken, readRun } = serve(undefined, runRow('running'));
    const answered = await ask(request('acme/widgets.git', formatGitCredential(run)));
    expect(await answered.json()).toEqual({ token: 'ghs_factory_widgets' });
    expect(readRun).toHaveBeenCalledWith(RUN_ID);
    expect(getProjectToken).toHaveBeenCalledWith(factory, { owner: 'acme', repo: 'widgets' });

    expect((await ask(request('acme/outside', formatGitCredential(run)))).status).toBe(403);
  });

  test('a named project gives the engine that reach, and a run only ever its own', async () => {
    const { ask } = serve(undefined, runRow('running'));
    const asking = (credential: string) =>
      ask({ ...request('acme/widgets', credential), project: 'acme/other' });
    expect(await (await asking(formatGitCredential(engine))).json()).toEqual({
      token: 'ghs_other_widgets',
    });
    expect(await (await asking(formatGitCredential(run))).json()).toEqual({
      token: 'ghs_factory_widgets',
    });
  });

  test('an outside-reach refusal names the project whose list would admit the repository', async () => {
    const folder = { kind: 'folder' as const, slug: 'services' };
    const { ask } = serve(undefined, { ...runRow('running'), project: folder });
    const refused = await ask(request('acme/outside', formatGitCredential(run)));
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      error: 'credential refused',
      refused: 'outside_reach',
      project: '_folder/services',
    });
  });

  test("a folder run's credential reaches the repositories its project lists", async () => {
    const folder = { kind: 'folder' as const, slug: 'services' };
    const { ask } = serve(undefined, { ...runRow('running'), project: folder });
    const answered = await ask(request('acme/billing', formatGitCredential(run)));
    expect(await answered.json()).toEqual({ token: 'ghs_services_billing' });
  });

  test('a folder run whose project has no entry is refused by the real reach, before GitHub', async () => {
    // The real provider: a folder project's reach is only its entry, and without one it is
    // empty (`tokenReachFor`). The key is a placeholder; a GitHub call would fail the test.
    const provider = createGitHubAppAuthProvider(
      {
        appId: '1',
        slug: 'archon-test',
        privateKey: 'placeholder',
        apiBaseUrl: 'https://api.github.com',
      },
      async () => []
    );
    const host = parseGitHubHost('https://github.com');
    if (!host) throw new Error('bad fixture host');
    const handle = createGitCredentialHandler({
      getProjectToken: (project, requested) => provider.getProjectToken(project, requested),
      github: host,
      readRun: async () => ({
        ...runRow('running'),
        project: { kind: 'folder', slug: 'services' },
      }),
      readTurn: async () => null,
      engineCredentialHash: hashGitCredentialSecret(engine.secret),
    });
    const fetchSpy = spyOn(globalThis, 'fetch');
    try {
      const answered = await handle(post(request('acme/api', formatGitCredential(run))));
      expect(answered.status).toBe(403);
      expect(await answered.json()).toMatchObject({
        refused: 'outside_reach',
        project: '_folder/services',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test.each([
    ['no credential', runRow('running'), undefined],
    ['a wrong engine secret', null, formatGitCredential({ holder: 'engine', secret: run.secret })],
    [
      'a wrong run secret',
      runRow('running'),
      formatGitCredential({ ...run, secret: engine.secret }),
    ],
    ['an unknown run', null, formatGitCredential(run)],
    [
      'a run that predates credentials',
      { ...runRow('running'), metadata: {} },
      formatGitCredential(run),
    ],
    ['an ended run', runRow('completed'), formatGitCredential(run)],
    ['a paused run', runRow('paused'), formatGitCredential(run)],
    // Back in pending on its way to a resume, a run still holds the previous attempt's hash.
    ['a pending run', runRow('pending'), formatGitCredential(run)],
    [
      'a run with no GitHub project',
      { ...runRow('running'), project: null },
      formatGitCredential(run),
    ],
  ] as const)('refuses %s without a token', async (_case, row, credential) => {
    const { ask, getProjectToken } = serve(undefined, row);
    const refused = await ask(request('acme/factory', credential));
    expect(refused.status).toBe(403);
    // Only an outside-reach refusal says why: the others name nothing a caller could use.
    expect(await refused.json()).toEqual({ error: 'credential refused' });
    expect(getProjectToken).not.toHaveBeenCalled();
  });

  test('a live chat turn is refused for a wrong secret and logged without it', async () => {
    log.warn.mockClear();
    const { ask, getProjectToken } = serve(undefined, null, {
      credentialHash: hashGitCredentialSecret(turn.secret),
      project: factory,
    });
    const wrong = formatGitCredential({ ...turn, secret: run.secret });
    expect((await ask(request('acme/factory', wrong))).status).toBe(403);
    expect(getProjectToken).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalled();
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(run.secret);
  });

  test('a holder that is not a run id never reaches the run store', async () => {
    const { ask, readRun } = serve();
    const refused = await ask(
      request('acme/factory', formatGitCredential({ ...run, holder: "x'--" }))
    );
    expect(refused.status).toBe(403);
    expect(readRun).not.toHaveBeenCalled();
  });

  test('a refusal is logged without the secret', async () => {
    log.warn.mockClear();
    const { ask } = serve(undefined, runRow('completed'));
    await ask(request('acme/factory', formatGitCredential(run)));
    expect(log.warn).toHaveBeenCalled();
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(run.secret);
  });

  test('answers only POST /git-credential', async () => {
    const { handle, getProjectToken } = serve();
    const body = request('acme/demo', formatGitCredential(engine));
    expect((await handle(post(body, '/internal/git-credential'))).status).toBe(404);
    expect(
      (await handle(new Request('http://127.0.0.1/git-credential', { method: 'GET' }))).status
    ).toBe(404);
    expect(getProjectToken).not.toHaveBeenCalled();
  });
});

describe('parseGitCredentialPath', () => {
  test.each([
    ['alice/widgets', { owner: 'alice', repo: 'widgets' }],
    ['alice/widgets.git', { owner: 'alice', repo: 'widgets' }],
    // GitHub repo names are case-sensitive at the API layer.
    ['Alice/Widgets', { owner: 'Alice', repo: 'Widgets' }],
    ['alice-org/my.repo-1', { owner: 'alice-org', repo: 'my.repo-1' }],
  ])('parses %s', (path, expected) => {
    expect(parseGitCredentialPath(path)).toEqual(expected);
  });

  test('accepts dot-prefixed and inner-dot identities supported by URL registration', () => {
    for (const identity of ['owner/.github-private', '.owner/repo', 'ow..ner/re..po']) {
      const [owner, repo] = identity.split('/');
      expect(parseGitCredentialPath(identity)).toEqual({ owner, repo });
      expect(parseGitCredentialPath(`${identity}.git`)).toEqual({ owner, repo });
    }
  });

  test('rejects anything that is not one owner/repo identity', () => {
    for (const path of [
      '',
      'justowner',
      'owner/repo/subpath',
      '/alice/widgets',
      'alice\0bad/widgets',
      'alice/widgets\0bad',
      'owner/.',
      './repo',
      'owner/..',
      '../repo',
      'owner/.../repo',
      'owner/.git',
      'owner/../repo',
      'owner/repo/',
      'owner/repo name',
      'owner/repo%2Fsub',
      'owner/repo\\sub',
      'owner/repo?query',
    ]) {
      expect(parseGitCredentialPath(path)).toBeNull();
    }
  });
});

describe('startGitCredentialSource', () => {
  const trackTempRoot = trackTempRoots();

  test('binds loopback on an OS-chosen port and serves the engine credential it publishes', async () => {
    const keys = ['ARCHON_HOME', GIT_CREDENTIAL_ENV_KEY, GIT_CREDENTIAL_PORT_ENV, 'GITHUB_URL'];
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    process.env.ARCHON_HOME = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-credsrc-')));
    delete process.env.GITHUB_URL;
    const serveSpy = spyOn(Bun, 'serve');
    const getProjectToken = mock(async (_project: GitHubTokenProject) => 'ghs_engine');
    const source = startGitCredentialSource({ getProjectToken }, noRuns);
    try {
      expect(serveSpy.mock.calls[0]?.[0]).toMatchObject({ hostname: '127.0.0.1', port: 0 });
      expect(source.port).toBeGreaterThan(0);
      expect(process.env[GIT_CREDENTIAL_PORT_ENV]).toBe(String(source.port));
      const credential = process.env[GIT_CREDENTIAL_ENV_KEY];
      expect(credential).toBeString();

      const answered = await fetch(`http://127.0.0.1:${source.port}/git-credential`, {
        method: 'POST',
        body: JSON.stringify(request('acme/demo', credential)),
      });
      expect(await answered.json()).toEqual({ token: 'ghs_engine' });
      expect(getProjectToken).toHaveBeenCalledWith(
        { kind: 'repository', owner: 'acme', repo: 'demo' },
        { owner: 'acme', repo: 'demo' }
      );
    } finally {
      source.stop();
      serveSpy.mockRestore();
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  test("a chat turn's credential reaches its project until the turn is released", async () => {
    const keys = ['ARCHON_HOME', GIT_CREDENTIAL_ENV_KEY, GIT_CREDENTIAL_PORT_ENV, 'GITHUB_URL'];
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    process.env.ARCHON_HOME = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-credsrc-turn-')));
    delete process.env.GITHUB_URL;
    const store: GitCredentialRunStore = {
      ...noRuns,
      getCodebase: async id => ({
        id,
        name: 'acme/factory',
        repository_url: 'https://github.com/acme/factory',
        default_cwd: '/tmp/factory',
        storage_key: null,
        kind: 'repo',
      }),
    };
    const getProjectToken = mock(async (_project: GitHubTokenProject) => 'ghs_turn');
    const source = startGitCredentialSource({ getProjectToken }, store);
    const { credential, release } = holdTurnGitCredential('codebase-1');
    const ask = () =>
      fetch(`http://127.0.0.1:${source.port}/git-credential`, {
        method: 'POST',
        body: JSON.stringify(request('acme/widgets', credential)),
      });
    try {
      expect(await (await ask()).json()).toEqual({ token: 'ghs_turn' });
      expect(getProjectToken).toHaveBeenCalledWith(factory, { owner: 'acme', repo: 'widgets' });
      release();
      expect((await ask()).status).toBe(403);
      expect(getProjectToken).toHaveBeenCalledTimes(1);
    } finally {
      source.stop();
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  test("a running run's credential gets a token for its project through the workflow store", async () => {
    const keys = ['ARCHON_HOME', GIT_CREDENTIAL_ENV_KEY, GIT_CREDENTIAL_PORT_ENV, 'GITHUB_URL'];
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    process.env.ARCHON_HOME = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-credsrc-run-')));
    delete process.env.GITHUB_URL;
    const codebaseId = '33333333-3333-4333-8333-333333333333';
    // What dispatch writes when it binds the run's credential (`bindRunGitCredential`).
    const store = {
      getWorkflowRun: mock(async (id: string) =>
        id === RUN_ID
          ? {
              status: 'running' as const,
              codebase_id: codebaseId,
              metadata: { git_credential_sha256: hashGitCredentialSecret(run.secret) },
            }
          : null
      ),
      getCodebase: mock(async (id: string) =>
        id === codebaseId
          ? {
              id,
              name: 'acme/factory',
              repository_url: 'https://github.com/acme/factory',
              default_cwd: '/tmp/factory',
              storage_key: null,
              kind: 'repo' as const,
            }
          : null
      ),
    };
    const getProjectToken = mock(async (_project: GitHubTokenProject) => 'ghs_run');
    const source = startGitCredentialSource({ getProjectToken }, store);
    try {
      const answered = await fetch(`http://127.0.0.1:${source.port}/git-credential`, {
        method: 'POST',
        body: JSON.stringify(request('acme/widgets.git', formatGitCredential(run))),
      });
      expect(await answered.json()).toEqual({ token: 'ghs_run' });
      expect(getProjectToken).toHaveBeenCalledWith(factory, { owner: 'acme', repo: 'widgets' });
    } finally {
      source.stop();
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });
});

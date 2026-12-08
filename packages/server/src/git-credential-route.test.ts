import { describe, expect, mock, spyOn, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { parseGitHubHost } from '@archon/git';
import { createGitHubAppAuthProvider } from '@archon/core';
import { OutsideTokenReachError } from '@archon/core/github-auth/errors';
import {
  type GitHubTokenProject,
  formatGitCredential,
  hashGitCredentialSecret,
  newGitCredential,
} from '@archon/workflows/run-git-credential-binding';
import { type GitCredentialRun, registerGitCredentialRoute } from './git-credential-route';
import { getLog } from './server-log';

const RUN_ID = '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
const engine = newGitCredential('engine');
const run = newGitCredential(RUN_ID);
const factory = { kind: 'repository' as const, owner: 'acme', repo: 'factory' };

function serve(webUrl = 'https://github.com', runRow: GitCredentialRun | null = null) {
  const host = parseGitHubHost(webUrl);
  if (!host) throw new Error('bad fixture host');
  const getProjectToken = mock(
    async (project: GitHubTokenProject, requested: { owner: string; repo: string }) => {
      const name = project.kind === 'folder' ? project.slug : project.repo;
      if (requested.repo === 'outside') throw new OutsideTokenReachError(name, 'acme/outside');
      return `ghs_${name}_${requested.repo}`;
    }
  );
  const readRun = mock(async (_runId: string) => runRow);
  const app = new OpenAPIHono();
  registerGitCredentialRoute(
    app,
    { github: { getGitHubHost: () => host, getProjectToken }, readRun },
    hashGitCredentialSecret(engine.secret)
  );
  const ask = (body: Record<string, unknown>) =>
    app.request('/internal/git-credential', { method: 'POST', body: JSON.stringify(body) });
  return { ask, getProjectToken, readRun };
}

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

describe('/internal/git-credential', () => {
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
    const app = new OpenAPIHono();
    registerGitCredentialRoute(
      app,
      {
        github: {
          getGitHubHost: () => host,
          getProjectToken: (project, requested) => provider.getProjectToken(project, requested),
        },
        readRun: async () => ({
          ...runRow('running'),
          project: { kind: 'folder', slug: 'services' },
        }),
      },
      hashGitCredentialSecret(engine.secret)
    );
    const fetchSpy = spyOn(globalThis, 'fetch');
    try {
      const answered = await app.request('/internal/git-credential', {
        method: 'POST',
        body: JSON.stringify(request('acme/api', formatGitCredential(run))),
      });
      expect(answered.status).toBe(403);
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
    expect(getProjectToken).not.toHaveBeenCalled();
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
    const warn = spyOn(getLog(), 'warn');
    try {
      const { ask } = serve(undefined, runRow('completed'));
      await ask(request('acme/factory', formatGitCredential(run)));
      expect(warn).toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).not.toContain(run.secret);
    } finally {
      warn.mockRestore();
    }
  });
});

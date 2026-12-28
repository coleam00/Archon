import { GIT_CREDENTIAL_PORT_ENV } from '@archon/paths/github-token-env';
import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenAPIHono } from '@hono/zod-openapi';
import { rootLogger, setLogSink } from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { PluginDiscovery } from '@archon/forge/discovery';
import type {
  ForgeError,
  ForgeRequest,
  ForgeResponse,
  PluginMetadata,
  RepoOverview,
} from '@archon/forge/operations';
import { dispatchForge } from '@archon/forge/dispatch';
import { hostForgeDiscovery } from '@archon/forge/host-plugins';
import { projectCredentialEnv, type ProjectCodebase } from '@archon/adapters/project-forge-access';
import { createProjectForgeReader, type ProjectForgeDeps } from '../services/project-forge';
import { registerProjectForgeRoute } from './api.project-forge';
import { projectForgeSchema, type ProjectForge } from './schemas/forge.schemas';

const NOW = Date.parse('2026-11-27T12:00:00.000Z');

const github = {
  protocol: 1,
  name: 'github',
  version: '1',
  forge: 'github',
  hosts: ['github.com'],
  capabilities: ['resolve', 'repo.overview'],
  token_env: ['GH_TOKEN'],
  display: { name: 'GitHub', icon: 'PHN2Zy8+' },
  remedies: { unsupported_op: 'Update the plugin.', no_credential: 'Set GH_TOKEN.' },
} satisfies PluginMetadata;
const gitlab = {
  ...github,
  name: 'gitlab',
  version: '3',
  forge: 'gitlab',
  hosts: ['gitlab.example'],
  display: { name: 'GitLab' },
} satisfies PluginMetadata;

const codebases: Record<string, ProjectCodebase> = {
  archon: {
    id: 'archon',
    kind: 'repo',
    repository_url: 'https://github.com/acme/archon.git',
    name: 'archon',
    default_cwd: '/w',
    storage_key: null,
  },
  lab: {
    id: 'lab',
    kind: 'repo',
    repository_url: 'https://gitlab.example/group/lab.git',
    name: 'lab',
    default_cwd: '/w',
    storage_key: null,
  },
  unclaimed: {
    id: 'unclaimed',
    kind: 'repo',
    repository_url: 'https://forge.other/a/b.git',
    name: 'unclaimed',
    default_cwd: '/w',
    storage_key: null,
  },
  folder: {
    id: 'folder',
    kind: 'folder',
    repository_url: null,
    name: 'folder',
    default_cwd: '/w',
    storage_key: null,
  },
};

function overviewOf(host: string, path: string, facts: Partial<RepoOverview> = {}): RepoOverview {
  const url = `https://${host}/${path}`;
  return {
    repo: { host, path },
    since: '2026-11-20T12:00:00.000Z',
    url,
    name: path,
    description: null,
    stars: 4,
    stats: {
      issues_open: { count: 3, url: `${url}/issues` },
      prs_open: { count: 0, url: `${url}/pulls` },
      prs_draft: { count: 1, url: `${url}/pulls?draft` },
    },
    pull_requests: [],
    issues: [],
    ...facts,
  };
}

/** The user a test names for a caller whose identity could not be resolved. */
const UNIDENTIFIED = 'unidentified';

/** What a test breaks before the overview is read. */
interface Faults {
  discovery?: Error;
  resolve?: ForgeError;
  credential?: Error;
}

/** A fake forge: two plugins, and an `repo.overview` answer the test chooses. */
function forgeWorld(
  overview: (request: ForgeRequest) => RepoOverview | ForgeError,
  faults: Faults = {},
  /** Each plugin's `token_env` from Archon's config, which replaces the plugin's own. */
  pluginTokenEnv: ReadonlyMap<string, string> = new Map(),
  installed: PluginMetadata[] = [github, gitlab]
) {
  const plugins = installed.map(metadata => ({
    metadata,
    command: 'unused',
    args: [],
    source: metadata.name,
    origin: 'source' as const,
  }));
  const discovery: PluginDiscovery = {
    plugins,
    unavailable: [],
    byHost: new Map(plugins.flatMap(plugin => plugin.metadata.hosts.map(host => [host, plugin]))),
    remoteAliases: new Map(),
    hostConfig: new Map(),
    pluginTokenEnv,
  };
  const calls: { op: string; user: string | undefined }[] = [];
  let now = NOW;
  let discoveries = 0;
  let held: Promise<void> | undefined;
  const deps: ProjectForgeDeps = {
    discover: async () => {
      discoveries++;
      if (faults.discovery) throw faults.discovery;
      return discovery;
    },
    dispatch: async (request, options) => {
      calls.push({ op: request.op, user: options.credentialEnv?.FORGE_USER });
      const answer = (response: object): { response: ForgeResponse } => ({
        response: { operationId: request.operationId, ...response } as ForgeResponse,
      });
      if (request.op === 'resolve') {
        if (faults.resolve) return answer({ ok: false, error: faults.resolve });
        const { host, pathname } = new URL(request.remote ?? '');
        const plugin = discovery.byHost.get(host)?.metadata;
        const value = plugin
          ? {
              kind: 'resolved',
              forge: plugin.forge,
              repo: { host, path: pathname.slice(1).replace(/\.git$/, '') },
              plugin: { name: plugin.name, version: plugin.version },
            }
          : { kind: 'none', forge: 'none' };
        return answer({ ok: true, result: { op: 'resolve', value } });
      }
      await held;
      const result = overview(request);
      return 'kind' in result
        ? answer({ ok: false, error: result })
        : answer({ ok: true, result: { op: 'repo.overview', value: result } });
    },
    credentialEnv: async (_codebase, userId) => {
      if (faults.credential) throw faults.credential;
      return { FORGE_USER: userId };
    },
    now: () => new Date(now),
  };
  const read = createProjectForgeReader(deps);
  const app = new OpenAPIHono();
  registerProjectForgeRoute(app, {
    getCodebase: async id => codebases[id] ?? null,
    caller: async c => {
      const user = c.req.header('x-test-user');
      return user === UNIDENTIFIED
        ? { error: c.json({ error: 'The caller could not be identified' }, 503) }
        : { userId: user };
    },
    readProjectForge: read,
  });
  const get = async (id: string, user?: string, query = '') => {
    const response = await app.request(`/api/codebases/${id}/forge${query}`, {
      headers: user ? { 'x-test-user': user } : {},
    });
    return { status: response.status, body: (await response.json()) as ProjectForge };
  };
  return {
    get,
    refresh: (id: string, user?: string) => get(id, user, '?refresh=true'),
    overviews: () => calls.filter(call => call.op === 'repo.overview'),
    discoveries: () => discoveries,
    advance: (ms: number) => {
      now += ms;
    },
    /** Keeps every `repo.overview` unanswered until the returned function is called. */
    hold: (): (() => void) => {
      let release = (): void => undefined;
      held = new Promise(resolve => {
        release = resolve;
      });
      return () => release();
    },
  };
}

const answering = (faults?: Faults) =>
  forgeWorld(
    request =>
      request.op === 'repo.overview'
        ? overviewOf(request.repo.host, request.repo.path, { since: request.since })
        : { kind: 'invalid_request', message: 'unexpected operation' },
    faults
  );
const failing = (error: ForgeError) => forgeWorld(() => error);

describe('GET /api/codebases/{id}/forge', () => {
  test('a GitHub-backed project answers its forge, plugin and overview', async () => {
    const world = answering();
    const { status, body } = await world.get('archon');
    expect(status).toBe(200);
    expect(projectForgeSchema.parse(body)).toEqual(body);
    expect(body).toMatchObject({
      kind: 'forge',
      forge: { name: 'GitHub', icon: 'PHN2Zy8+' },
      repo: { host: 'github.com', path: 'acme/archon' },
      plugin: { name: 'github', version: '1' },
      overview: {
        status: 'ok',
        syncedAt: '2026-11-27T12:00:00.000Z',
        // The window the server asks for is the seven days before now.
        value: { name: 'acme/archon', since: '2026-11-20T12:00:00.000Z' },
      },
    });
  });

  test('another forge is labelled by its own plugin, through the same path', async () => {
    const { body } = await answering().get('lab');
    expect(body).toMatchObject({
      kind: 'forge',
      forge: { name: 'GitLab' },
      repo: { host: 'gitlab.example', path: 'group/lab' },
      plugin: { name: 'gitlab', version: '3' },
      overview: { status: 'ok', value: { url: 'https://gitlab.example/group/lab' } },
    });
    expect(body.kind === 'forge' && 'icon' in body.forge).toBe(false);
  });

  test('a folder project and a remote no plugin claims have no forge', async () => {
    const world = answering();
    expect(await world.get('folder')).toEqual({ status: 200, body: { kind: 'none' } });
    expect(world.discoveries()).toBe(0);
    expect(await world.get('unclaimed')).toEqual({ status: 200, body: { kind: 'none' } });
    expect(world.overviews()).toHaveLength(0);
  });

  test('a fact the forge lacks is absent, and a zero count is present', async () => {
    const world = forgeWorld(request => {
      if (request.op !== 'repo.overview') throw new Error('unexpected operation');
      const { stars: _stars, stats, ...facts } = overviewOf(request.repo.host, request.repo.path);
      const { prs_draft: _drafts, ...reported } = stats;
      return { ...facts, stats: reported };
    });
    const { body } = await world.get('archon');
    if (body.kind !== 'forge' || body.overview.status !== 'ok') throw new Error('no overview');
    expect('stars' in body.overview.value).toBe(false);
    expect(Object.keys(body.overview.value.stats)).toEqual(['issues_open', 'prs_open']);
    expect(body.overview.value.stats.prs_open?.count).toBe(0);
  });

  test('a plugin that does not declare the operation gives no forge and is never asked for it', async () => {
    const world = forgeWorld(
      () => ({ kind: 'invalid_request', message: 'unexpected operation' }),
      {},
      new Map(),
      [{ ...github, capabilities: ['resolve'] }, gitlab]
    );
    expect(await world.get('archon')).toEqual({ status: 200, body: { kind: 'none' } });
    expect(world.overviews()).toHaveLength(0);
    // The plugin of another remote that declares it still gives that project its forge.
    expect((await world.get('lab')).body).toMatchObject({
      kind: 'forge',
      forge: { name: 'GitLab' },
    });
  });

  test('a plugin that declares the operation and then refuses it fails the overview with its remedy', async () => {
    const { status, body } = await failing({
      kind: 'unsupported_op',
      message: 'plugin github does not support repo.overview',
    }).get('archon');
    expect(status).toBe(200);
    expect(body).toMatchObject({
      kind: 'forge',
      forge: { name: 'GitHub' },
      overview: {
        status: 'failed',
        error: { kind: 'unsupported_op' },
        remedy: 'Update the plugin.',
      },
    });
  });

  test('a forge error is a failed overview with its kind, never an empty one', async () => {
    for (const kind of ['authorization', 'rate_limited', 'unavailable'] as const) {
      const { body } = await failing({ kind, message: `the forge said ${kind}` }).get('archon');
      expect(body).toMatchObject({
        kind: 'forge',
        overview: { status: 'failed', error: { kind, message: `the forge said ${kind}` } },
      });
      expect(JSON.stringify(body)).not.toContain('"count"');
    }
    const { body } = await failing({ kind: 'no_credential', message: 'no token' }).get('archon');
    expect(body).toMatchObject({ overview: { status: 'failed', remedy: 'Set GH_TOKEN.' } });
  });

  test('a missing credential names the token_env Archon is configured with, not the plugin default', async () => {
    const configured = forgeWorld(
      () => ({ kind: 'no_credential', message: 'credential environment ACME_TOKEN is not set' }),
      {},
      new Map([['github', 'ACME_TOKEN']])
    );
    const { body } = await configured.get('archon');
    if (body.kind !== 'forge' || body.overview.status !== 'failed') throw new Error('no failure');
    expect(body.overview.remedy).toContain('ACME_TOKEN');
    expect(body.overview.remedy).not.toContain('GH_TOKEN');
  });

  test('a plugin process failure never returns what the process printed', async () => {
    const { body } = await failing({
      kind: 'process_failed',
      message: 'plugin exited 1: token ghp_leaked in stderr',
      exitCode: 1,
    }).get('archon');
    expect(body).toMatchObject({
      overview: {
        status: 'failed',
        error: { kind: 'process_failed', message: 'The forge plugin could not be run.' },
      },
    });
  });

  test('a failure the host explains, such as a broken login, keeps its message', async () => {
    const message = 'gh auth token --hostname github.com failed; repair the gh login';
    const { body } = await failing({ kind: 'process_failed', message }).get('archon');
    expect(body).toMatchObject({
      overview: { status: 'failed', error: { kind: 'process_failed', message } },
    });
  });

  test('a credential Archon cannot resolve is a failed overview of the same forge', async () => {
    const world = answering({ credential: new Error('no installation for acme-secret-org') });
    const { status, body } = await world.get('archon');
    expect(status).toBe(200);
    expect(body).toMatchObject({
      kind: 'forge',
      forge: { name: 'GitHub' },
      repo: { host: 'github.com', path: 'acme/archon' },
      overview: { status: 'failed', error: { kind: 'no_credential' } },
    });
    expect(JSON.stringify(body)).not.toContain('acme-secret-org');
    // The plugin's remedy is about its own token, which would not repair Archon's credential.
    expect(body.kind === 'forge' && 'remedy' in body.overview).toBe(false);
    expect(world.overviews()).toHaveLength(0);
  });

  test('a remote Archon cannot resolve is unresolved, never no forge, and is read again', async () => {
    const stopped = answering({
      resolve: {
        kind: 'process_failed',
        message: 'forge plugin exited 2: token ghp_leaked in stderr',
        exitCode: 2,
      },
    });
    const { status, body } = await stopped.get('archon');
    expect(status).toBe(200);
    expect(body).toMatchObject({ kind: 'unresolved', error: { kind: 'process_failed' } });
    expect(JSON.stringify(body)).not.toContain('ghp_leaked');
    await stopped.get('archon');
    expect(stopped.discoveries()).toBe(2);
    expect(stopped.overviews()).toHaveLength(0);

    const undiscovered = answering({ discovery: new Error('plugins directory unreadable') });
    expect((await undiscovered.get('archon')).body).toMatchObject({ kind: 'unresolved' });
    await undiscovered.get('archon');
    expect(undiscovered.discoveries()).toBe(2);
  });

  test('a forge config Archon refuses is shown with its file, key and reason', async () => {
    const refusal = await hostForgeDiscovery(
      { ARCHON_HOME: '/archon-home' },
      { readConfig: async () => ({ hosts: { 'forge.example/git': 'github' } }) }
    ).catch((error: unknown) => error as Error);
    if (!(refusal instanceof Error)) throw new Error('the config was accepted');
    const { body } = await answering({ discovery: refusal }).get('archon');
    expect(body).toMatchObject({ kind: 'unresolved', error: { message: refusal.message } });
  });

  test('one read answers a project and user for a minute, and a failure is read again', async () => {
    const world = answering();
    await world.get('archon', 'ada');
    await world.get('archon', 'ada');
    expect(world.overviews()).toEqual([{ op: 'repo.overview', user: 'ada' }]);

    await world.get('archon', 'grace');
    expect(world.overviews().map(call => call.user)).toEqual(['ada', 'grace']);

    world.advance(61_000);
    await world.get('archon', 'ada');
    expect(world.overviews().map(call => call.user)).toEqual(['ada', 'grace', 'ada']);

    const broken = failing({ kind: 'authorization', message: 'bad credentials' });
    await broken.get('archon');
    await broken.get('archon');
    expect(broken.overviews()).toHaveLength(2);
  });

  const syncedAt = (body: ProjectForge): string | undefined =>
    body.kind === 'forge' && body.overview.status === 'ok' ? body.overview.syncedAt : undefined;

  test('a refresh reads the forge inside the minute, and its answer is the one kept', async () => {
    const world = answering();
    const first = await world.get('archon', 'ada');
    world.advance(10_000);
    const refreshed = await world.refresh('archon', 'ada');
    expect(world.overviews()).toHaveLength(2);
    expect(syncedAt(refreshed.body)).toBe('2026-11-27T12:00:10.000Z');
    expect(syncedAt(refreshed.body)).not.toBe(syncedAt(first.body));

    world.advance(10_000);
    const later = await world.get('archon', 'ada');
    expect(world.overviews()).toHaveLength(2);
    expect(syncedAt(later.body)).toBe('2026-11-27T12:00:10.000Z');

    // A refresh after the first has settled reads again rather than repeating it.
    world.advance(10_000);
    const again = await world.refresh('archon', 'ada');
    expect(world.overviews()).toHaveLength(3);
    expect(syncedAt(again.body)).toBe('2026-11-27T12:00:30.000Z');
  });

  test('refreshes asked for together cost the forge one read', async () => {
    const world = answering();
    await world.get('archon', 'ada');
    const release = world.hold();
    const both = Promise.all([world.refresh('archon', 'ada'), world.refresh('archon', 'ada')]);
    // Both requests reach the reader before the forge answers either.
    await new Promise(resolve => setTimeout(resolve, 0));
    release();
    const [one, other] = await both;
    expect(world.overviews()).toHaveLength(2);
    expect(one.body).toEqual(other.body);
  });

  test('a refresh does not join an ordinary read already in flight', async () => {
    const world = answering();
    const release = world.hold();
    const ordinary = world.get('archon', 'ada');
    await new Promise(resolve => setTimeout(resolve, 0));
    const refreshed = world.refresh('archon', 'ada');
    await new Promise(resolve => setTimeout(resolve, 0));
    release();
    await Promise.all([ordinary, refreshed]);
    expect(world.overviews()).toHaveLength(2);
    await world.get('archon', 'ada');
    expect(world.overviews()).toHaveLength(2);
  });

  test('a refresh still in flight past the minute is joined, not read again', async () => {
    const world = answering();
    const release = world.hold();
    const first = world.refresh('archon', 'ada');
    await new Promise(resolve => setTimeout(resolve, 0));
    world.advance(61_000);
    const second = world.refresh('archon', 'ada');
    await new Promise(resolve => setTimeout(resolve, 0));
    release();
    const [one, other] = await Promise.all([first, second]);
    expect(world.overviews()).toHaveLength(1);
    expect(world.discoveries()).toBe(1);
    expect(one.body).toEqual(other.body);
  });

  test("a read's minute starts when its answer arrives, not when it was asked for", async () => {
    const world = answering();
    const release = world.hold();
    const slow = world.get('archon', 'ada');
    await new Promise(resolve => setTimeout(resolve, 0));
    world.advance(50_000);
    release();
    await slow;
    // 80 s after the read began, 30 s after its answer: still the same read.
    world.advance(30_000);
    await world.get('archon', 'ada');
    expect(world.overviews()).toHaveLength(1);
    world.advance(31_000);
    await world.get('archon', 'ada');
    expect(world.overviews()).toHaveLength(2);
  });

  test('a refresh that fails is answered as failed, and the read it replaced is not kept', async () => {
    let failure: ForgeError | undefined;
    const world = forgeWorld(request => {
      if (request.op !== 'repo.overview') throw new Error('unexpected operation');
      return failure ?? overviewOf(request.repo.host, request.repo.path);
    });
    await world.get('archon');
    failure = { kind: 'rate_limited', message: 'slow down' };
    expect((await world.refresh('archon')).body).toMatchObject({
      overview: { status: 'failed', error: { kind: 'rate_limited' } },
    });
    // The next ordinary read asks the forge, rather than answering the earlier success.
    expect((await world.get('archon')).body).toMatchObject({ overview: { status: 'failed' } });
    expect(world.overviews()).toHaveLength(3);
  });

  test('a caller who could not be identified is refused before any forge read or refresh', async () => {
    const world = answering();
    expect((await world.get('archon', UNIDENTIFIED)).status).toBe(503);
    expect((await world.refresh('archon', UNIDENTIFIED)).status).toBe(503);
    expect(world.discoveries()).toBe(0);
  });

  test('an unknown codebase is not found', async () => {
    expect((await answering().get('missing')).status).toBe(404);
  });
});

/**
 * A reader whose `resolve` is faked to the remote's host and path and the plugin claiming
 * that host, while every other op goes through the real `dispatchForge` with `serverEnv` as
 * the server's own environment.
 */
const readWith = (
  discovery: PluginDiscovery,
  serverEnv: NodeJS.ProcessEnv,
  credentialEnv: ProjectForgeDeps['credentialEnv']
) =>
  createProjectForgeReader({
    discover: async () => discovery,
    dispatch: (request, options) => {
      if (request.op !== 'resolve') return dispatchForge(request, { ...options, env: serverEnv });
      const { host, pathname } = new URL(request.remote ?? '');
      const plugin = discovery.byHost.get(host)?.metadata;
      if (plugin === undefined) throw new Error(`no test plugin claims ${host}`);
      return Promise.resolve({
        response: {
          operationId: request.operationId,
          ok: true,
          result: {
            op: 'resolve',
            value: {
              kind: 'resolved',
              forge: plugin.forge,
              repo: { host, path: pathname.slice(1).replace(/\.git$/, '') },
              plugin: { name: plugin.name, version: plugin.version },
            },
          },
        },
      });
    },
    credentialEnv,
    now: () => new Date(NOW),
  });

/**
 * Which credential a read hands its plugin, through the real per-user resolver and the real
 * `dispatchForge` for `resolve` and the overview. The plugin is a real process that keeps
 * the remote's authority as written (`github.com:443` stays so) and reports the token it
 * received as the overview's description. A refused credential never starts it.
 */
describe('the credential of a project forge read', () => {
  const USER_TOKEN = 'ada-personal-github-com-token';
  const SHARED_GH = 'shared-gh-token-from-the-server-env';
  const SHARED = 'shared-acme-token-from-the-server-env';
  // Dispatch redacts the token from the plugin's answer, so the plugin reports a label.
  const LABELS = {
    [USER_TOKEN]: 'user token',
    [SHARED_GH]: 'shared GH_TOKEN',
    [SHARED]: 'shared ACME_TOKEN',
    '': 'no token',
  };
  const tempRoot = trackTempRoots();
  const serverEnv: NodeJS.ProcessEnv = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^(GH|GITHUB)_(ENTERPRISE_)?TOKEN$/i.test(key))
    ),
    GH_TOKEN: SHARED_GH,
    ACME_TOKEN: SHARED,
  };
  const enterprise = {
    ...github,
    name: 'github-enterprise',
    hosts: ['github.acme.example'],
    display: { name: 'GitHub Enterprise' },
  } satisfies PluginMetadata;
  const codebase = (host: string): ProjectCodebase => ({
    id: host,
    name: host,
    default_cwd: '/w',
    storage_key: null,
    kind: 'repo',
    repository_url: `https://${host}/acme/archon.git`,
  });

  /**
   * Installed github.com, GitLab and GitHub Enterprise plugins, each declaring `GH_TOKEN`
   * (the GitLab one too, a GitHub-style name on another forge), with `config` standing in
   * for Archon's `forge.hosts` and `forge.plugins` token_env settings. `githubClaim` is the
   * host the github.com plugin claims.
   */
  function world(
    users: { perUser: boolean; tokens?: Record<string, string> },
    config: {
      hosts?: Record<string, string>;
      plugins?: Record<string, string>;
      githubClaim?: string;
    } = {}
  ) {
    const root = tempRoot(mkdtempSync(join(tmpdir(), 'project-forge-credential-')));
    const plugin = join(root, 'plugin.ts');
    writeFileSync(
      plugin,
      `const input = await Bun.stdin.json();
const [name, version, forge] = process.argv.slice(2);
const answer = result => process.stdout.write(JSON.stringify({ operationId: input.operationId, ok: true, result }));
if (input.op === 'resolve') {
  const [, authority, repoPath] = /^https:\\/\\/([^/]+)\\/(.+?)(?:\\.git)?$/.exec(input.remote);
  answer({ op: 'resolve', value: { kind: 'resolved', forge, repo: { host: authority.toLowerCase(), path: repoPath }, plugin: { name, version } } });
  process.exit(0);
}
const labels = ${JSON.stringify(LABELS)};
const { host, path } = input.repo;
const value = {
  ...${JSON.stringify(overviewOf('host', 'path'))},
  repo: input.repo,
  url: \`https://\${host}/\${path}\`,
  name: path,
  since: input.since,
  description: labels[process.env.ARCHON_FORGE_TOKEN ?? ''] ?? 'an unknown token',
};
answer({ op: 'repo.overview', value });
`
    );
    const githubHosts = { ...github, hosts: [config.githubClaim ?? 'github.com'] };
    const plugins = [githubHosts, gitlab, enterprise].map(metadata => ({
      metadata,
      command: process.execPath,
      args: [plugin, metadata.name, metadata.version, metadata.forge],
      source: metadata.name,
      origin: 'source' as const,
    }));
    const discovery: PluginDiscovery = {
      plugins,
      unavailable: [],
      byHost: new Map(plugins.flatMap(p => p.metadata.hosts.map(host => [host, p]))),
      remoteAliases: new Map(),
      hostConfig: new Map(
        Object.entries(config.hosts ?? {}).map(([host, token_env]) => [
          host,
          {
            plugin: plugins.find(p => p.metadata.hosts.includes(host))?.metadata.name ?? '',
            args: [],
            token_env,
          },
        ])
      ),
      pluginTokenEnv: new Map(Object.entries(config.plugins ?? {})),
    };
    const credentialEnv = projectCredentialEnv(
      () => ({
        isPerUserGitHubEnabled: () => users.perUser,
        getUserGithubToken: async (userId: string) => users.tokens?.[userId],
        store: { getCodebase: async () => null },
      }),
      serverEnv
    );
    const read = createProjectForgeReader({
      discover: async () => discovery,
      dispatch: (request, options) => dispatchForge(request, { ...options, env: serverEnv }),
      credentialEnv,
      now: () => new Date(NOW),
    });
    /** The token the plugin received, or the refusal when dispatch never started it. */
    return async (host: string, userId: string): Promise<string | { refused: string }> => {
      const forge = await read(codebase(host), userId);
      if (forge.kind !== 'forge') throw new Error(`expected a forge, got ${forge.kind}`);
      if (forge.overview.status === 'failed') return { refused: forge.overview.error.kind };
      return forge.overview.value.description ?? '';
    };
  }

  const connected = { perUser: true, tokens: { ada: USER_TOKEN } };

  test("a connected user's github.com read carries their own token, under a configured token_env too", async () => {
    expect(await world(connected)('github.com', 'ada')).toBe(LABELS[USER_TOKEN]);
    expect(await world(connected, { plugins: { github: 'ACME_TOKEN' } })('github.com', 'ada')).toBe(
      LABELS[USER_TOKEN]
    );
  });

  test.each([
    ['a bare github.com claim', 'github.com'],
    ['an explicit github.com:443 claim', 'github.com:443'],
  ])(
    "a connected user's read of an https://github.com:443 remote carries their token through %s",
    async (_label, githubClaim) => {
      expect(await world(connected, { githubClaim })('github.com:443', 'ada')).toBe(
        LABELS[USER_TOKEN]
      );
      const configured = world(connected, { githubClaim, plugins: { github: 'ACME_TOKEN' } });
      expect(await configured('github.com:443', 'ada')).toBe(LABELS[USER_TOKEN]);
    }
  );

  test('a user with no token of their own is refused, never handed the configured shared token', async () => {
    // The org-fallback opt-in, read from the process environment, would keep the shared token.
    const saved = process.env.ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK;
    process.env.ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK = 'false';
    try {
      const read = world({ perUser: true }, { plugins: { github: 'ACME_TOKEN' } });
      expect(await read('github.com', 'ada')).toEqual({ refused: 'no_credential' });
    } finally {
      if (saved === undefined) delete process.env.ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK;
      else process.env.ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK = saved;
    }
  });

  test("a GitLab read never receives the user's GitHub token, even under a GitHub-style name", async () => {
    // The GitLab plugin reads GH_TOKEN, and per-user GitHub governs GitHub only: the server's value.
    expect(await world(connected)('gitlab.example', 'ada')).toBe(LABELS[SHARED_GH]);
    expect(await world({ perUser: true })('gitlab.example', 'bob')).toBe(LABELS[SHARED_GH]);
  });

  test('a GitHub Enterprise read never receives a github.com token, nor the shared one', async () => {
    const declared = await world(connected)('github.acme.example', 'ada');
    const configured = await world(connected, { hosts: { 'github.acme.example': 'ACME_TOKEN' } })(
      'github.acme.example',
      'ada'
    );
    expect(declared).toEqual({ refused: 'no_credential' });
    expect(configured).toEqual({ refused: 'no_credential' });
  });

  test('with per-user GitHub off, the shared environment is the credential, as it is for a run', async () => {
    const read = world({ perUser: false }, { plugins: { github: 'ACME_TOKEN' } });
    expect(await read('github.com', 'ada')).toBe(LABELS[SHARED]);
  });
});

/**
 * A GitHub App install, through the real resolver and dispatch's real credential selection.
 * The plugin is a real process that answers only the token it expects, and the server's PATH
 * holds a `gh` with a login of its own, or no `gh` at all.
 */
describe('the credential of a project forge read in GitHub App mode', () => {
  const INSTALLATION = 'ghs_installation';
  const REFRESHED = 'ghs_refreshed_by_the_shim';
  const HOST_LOGIN = 'gho_the_server_login';
  const tempRoot = trackTempRoots();

  const executable = (path: string, script: string): void => {
    writeFileSync(path, script);
    chmodSync(path, 0o755);
  };

  /** A temp tree with the App's `gh` shim, a server `gh`, and a plugin expecting `token`. */
  function appWorld(token: string, serverGh: boolean) {
    const root = tempRoot(mkdtempSync(join(tmpdir(), 'project-forge-app-')));
    const shim = join(root, 'shim');
    const serverBin = join(root, 'server-bin');
    mkdirSync(shim);
    mkdirSync(serverBin);
    // The shim answers the forge's credential request only with the markers a run gives it.
    executable(
      join(shim, 'gh'),
      `#!/bin/sh
[ "$*" = "auth token --hostname github.com" ] || exit 3
[ "$GH_TOKEN" = "${INSTALLATION}" ] && [ "$ARCHON_GITHUB_APP_REPO" = "acme/archon" ] && [ "$ARCHON_GIT_CREDENTIAL_PORT" = "3090" ] || exit 4
echo ${REFRESHED}
`
    );
    if (serverGh) executable(join(serverBin, 'gh'), `#!/bin/sh\necho ${HOST_LOGIN}\n`);
    const plugin = join(root, 'plugin.ts');
    writeFileSync(
      plugin,
      `const input = await Bun.stdin.json();
const answer = body => process.stdout.write(JSON.stringify({ operationId: input.operationId, ...body }));
if (process.env.ARCHON_FORGE_TOKEN !== ${JSON.stringify(token)}) {
  answer({ ok: false, error: { kind: 'authorization', message: 'Bad credentials' } });
  process.exit(1);
}
const value = { ...${JSON.stringify(overviewOf('github.com', 'acme/archon'))}, since: input.since };
answer({ ok: true, result: { op: 'repo.overview', value } });
`
    );
    const discovered = {
      metadata: github,
      command: process.execPath,
      args: [plugin],
      source: 'github',
      origin: 'source' as const,
    };
    const discovery: PluginDiscovery = {
      plugins: [discovered],
      unavailable: [],
      byHost: new Map([['github.com', discovered]]),
      remoteAliases: new Map(),
      hostConfig: new Map(),
      pluginTokenEnv: new Map(),
    };
    const serverEnv: NodeJS.ProcessEnv = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => !['PATH', 'GH_TOKEN', 'GITHUB_TOKEN'].includes(key.toUpperCase())
        )
      ),
      PATH: serverBin,
    };
    const credentialEnv = projectCredentialEnv(
      () => ({
        githubApp: () => ({
          resolveInstallationToken: async () => INSTALLATION,
          installCliShim: () => shim,
          installCredentialHelper: () => '/archon/bin/git-credential-archon',
        }),
        isPerUserGitHubEnabled: () => false,
        store: { getCodebase: async () => null },
      }),
      serverEnv
    );
    return readWith(discovery, serverEnv, credentialEnv);
  }

  /** The App's loopback port, which the run resolver reads from the server's own environment. */
  async function withArchonPort<T>(port: string | undefined, read: () => Promise<T>): Promise<T> {
    const saved = process.env[GIT_CREDENTIAL_PORT_ENV];
    if (port === undefined) delete process.env[GIT_CREDENTIAL_PORT_ENV];
    else process.env[GIT_CREDENTIAL_PORT_ENV] = port;
    try {
      return await read();
    } finally {
      if (saved === undefined) delete process.env[GIT_CREDENTIAL_PORT_ENV];
      else process.env[GIT_CREDENTIAL_PORT_ENV] = saved;
    }
  }

  const SERVER_GH = [
    ['a server gh with its own login', true],
    ['no gh on the server PATH', false],
  ] as const;

  test.skipIf(process.platform === 'win32').each(SERVER_GH)(
    'with the refresh shim, the read takes the shim token, never the server gh, and logs no token (%s)',
    async (_label, serverGh) => {
      // Every level reaches the sink, so a token logged at debug is caught too.
      const logs: string[] = [];
      const level = rootLogger.level;
      rootLogger.level = 'trace';
      setLogSink(line => logs.push(line));
      let forge: ProjectForge;
      try {
        forge = await withArchonPort('3090', () =>
          appWorld(REFRESHED, serverGh)(codebases.archon, 'ada')
        );
      } finally {
        setLogSink(undefined);
        rootLogger.level = level;
      }
      expect(forge).toMatchObject({ kind: 'forge', overview: { status: 'ok' } });
      for (const secret of [INSTALLATION, REFRESHED, HOST_LOGIN]) {
        expect(JSON.stringify(forge)).not.toContain(secret);
        expect(logs.join('')).not.toContain(secret);
      }
    }
  );

  // The installation token is the credential the plugin accepts; the server's own login
  // would be refused. Only Windows has no refresh shim: elsewhere an App-mode process always
  // serves a credential source, and a resolution without one is refused.
  test.skipIf(process.platform !== 'win32')(
    'without the refresh shim (Windows), the read takes the installation token from the environment',
    async () => {
      const forge = await withArchonPort(undefined, () =>
        appWorld(INSTALLATION, true)(codebases.archon, 'ada')
      );
      expect(forge).toMatchObject({ kind: 'forge', overview: { status: 'ok' } });
    }
  );
});

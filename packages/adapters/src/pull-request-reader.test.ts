import { expect, test } from 'bun:test';
import { PluginDiscoveryError, type PluginDiscovery } from '@archon/forge/discovery';
import { dispatchForge } from '@archon/forge/dispatch';
import type {
  ForgeError,
  ForgePrRecord,
  ForgeRequest,
  ForgeResponse,
} from '@archon/forge/operations';
import { setLogSink } from '@archon/paths';
import {
  openBranchPullRequestReads,
  openPullRequestReads,
  type PullRequestAccess,
} from './pull-request-reader';

const COMMIT = 'c'.repeat(40);
/** A read of branch `topic` on `REMOTE`, as `project-1`. */
const topic = {
  remote: 'git@forge.test:acme/app.git',
  branch: 'topic',
  commits: [COMMIT],
  codebaseId: 'project-1',
};
const URL7 = 'https://forge.test/acme/app/pull/7';
const repo = { host: 'forge.test', path: 'acme/app' };
const plugin = {
  metadata: {
    name: 'pulls',
    version: '1',
    forge: 'github',
    token_env: ['PULLS_TOKEN'],
    capabilities: [],
  },
  origin: 'source',
};
const discovery = {
  plugins: [plugin],
  unavailable: [],
  byHost: new Map([['forge.test', plugin]]),
  remoteAliases: new Map(),
  hostConfig: new Map(),
  pluginTokenEnv: new Map(),
} as unknown as PluginDiscovery;

type Dispatch = PullRequestAccess['dispatch'];
type Answer = Awaited<ReturnType<Dispatch>>;
const named = { name: 'pulls', version: '1' };

/** A forge that resolves the URL and gives `answer` to any other read; it records what it was asked. */
function access(
  answer: Answer | ((request: ForgeRequest) => Answer),
  over: Partial<PullRequestAccess> = {}
) {
  const asked: { op: string; env?: NodeJS.ProcessEnv; appRefresh?: boolean }[] = [];
  const requests: ForgeRequest[] = [];
  const as: unknown[] = [];
  let searches = 0;
  const value: PullRequestAccess = {
    discover: async () => {
      searches += 1;
      return discovery;
    },
    dispatch: async (request: ForgeRequest, options) => {
      const { credentialEnv: env, appRefreshInCredentialEnv: appRefresh } = options;
      asked.push({ op: request.op, env, appRefresh });
      requests.push(request);
      if (request.op !== 'resolve') return typeof answer === 'function' ? answer(request) : answer;
      const { operationId } = request;
      const subject = { kind: 'pr' as const, number: 7 };
      return {
        plugin: named,
        response: {
          operationId,
          ok: true,
          result: {
            op: 'resolve',
            value: { kind: 'resolved', forge: 'pulls', repo, plugin: named, subject },
          },
        },
      };
    },
    env: {},
    credentialEnv: async () => async (codebase, userId, source) => {
      as.push([codebase, userId, source.names]);
      return { PULLS_TOKEN: 'project' };
    },
    ...over,
  };
  return {
    open: openPullRequestReads(value),
    openBranch: openBranchPullRequestReads(value),
    asked,
    requests,
    as,
    searches: () => searches,
  };
}

const refused = (kind: ForgeError['kind'], exitCode?: number): ForgeResponse => ({
  operationId: 'op',
  ok: false,
  error: { kind, message: 'raw output', ...(exitCode === undefined ? {} : { exitCode }) },
});

test('a read asks as the waiting project, with no user, and one pass searches for plugins once', async () => {
  const forge = access({
    response: refused('no_credential'),
    plugin: named,
    remedy: 'Set PULLS_TOKEN.',
  });
  const read = forge.open();
  // A missing credential is a failed read that names its repair.
  expect(await read(URL7, 'project-1')).toEqual({
    failure: { kind: 'no_credential', message: 'raw output. Set PULLS_TOKEN.' },
  });
  await read(URL7, 'project-1');
  expect(forge.as[0]).toEqual(['project-1', undefined, ['PULLS_TOKEN']]);
  expect(forge.asked.slice(0, 2)).toEqual([
    { op: 'resolve', env: undefined },
    { op: 'pr.view', env: { PULLS_TOKEN: 'project' }, appRefresh: true },
  ]);
  expect(forge.searches()).toBe(1);
  await forge.open()(URL7, 'project-1');
  expect(forge.searches()).toBe(2);
});

test('whatever goes wrong is a failure that names the error, and what was printed reaches no text and no log', async () => {
  const answered = { response: refused('process_failed', 3), plugin: named };
  const secret = async (): Promise<never> => {
    throw Object.assign(new TypeError('token ghp_secret'), { status: 401 });
  };
  const cases: [Partial<PullRequestAccess>, string, string?][] = [
    [{}, 'process_failed'],
    [{ credentialEnv: async () => secret }, 'no_credential', '(TypeError 401)'],
    [{ dispatch: secret }, 'process_failed', '(TypeError 401)'],
    [{ discover: secret }, 'process_failed', '(TypeError 401)'],
    [
      {
        discover: async () => {
          throw new PluginDiscoveryError('process_failed', 'ghp_secret');
        },
      },
      'process_failed',
      '(PluginDiscoveryError)',
    ],
  ];
  const logged: string[] = [];
  const previous = setLogSink(line => logged.push(line));
  try {
    for (const [over, kind, label = ''] of cases) {
      const forge = access(answered, over);
      for (const answer of [
        await forge.open()(URL7, 'project-1'),
        await forge.openBranch()(topic),
      ]) {
        expect(answer).toMatchObject({
          failure: { kind, message: expect.stringContaining(label) },
        });
        expect(JSON.stringify(answer)).not.toMatch(/ghp_secret|raw output/);
      }
    }
  } finally {
    setLogSink(previous);
  }
  expect(logged).toEqual([]);
});

type ForgeResult = Extract<ForgeResponse, { ok: true }>['result'];
const answered = (result: ForgeResult): Answer => ({
  plugin: named,
  response: { operationId: 'op', ok: true, result },
});
const pull = (
  number: number,
  state: ForgePrRecord['state'],
  over: Partial<ForgePrRecord> = {}
): ForgePrRecord => ({
  schemaVersion: 1,
  repo,
  number,
  url: `https://forge.test/acme/app/pull/${String(number)}`,
  head: 'topic',
  base: 'main',
  is_draft: false,
  state,
  head_repo: repo,
  head_revision: String(number).repeat(40),
  base_revision: null,
  maintainer_can_modify: null,
  ...over,
});

const EVERY_READ = ['pr.view', 'pr.view:any-state', 'pr.view:any-head-repo', 'pr.of-commit'];
type Held = ForgePrRecord | ForgeError['kind'] | undefined;

/** Discovery of one plugin, for `forge.test` unless `hosts` says otherwise. */
function discoveryOf(served: object | undefined, hosts = ['forge.test']): PluginDiscovery {
  return {
    ...discovery,
    plugins: served ? [served] : [],
    byHost: new Map(served ? hosts.map(host => [host, served]) : []),
  } as unknown as PluginDiscovery;
}

/** A forge that holds these pull requests; a commit that `commits` does not name is unknown. */
function forgeWith(holds: {
  capabilities?: string[];
  origin?: string;
  open?: Held;
  newest?: Held;
  commits?: Record<string, ForgePrRecord[] | ForgeError['kind']>;
}) {
  const { capabilities = EVERY_READ, origin = 'source', commits = { [COMMIT]: [] } } = holds;
  const served = { ...plugin, origin, metadata: { ...plugin.metadata, capabilities } };
  const failed = (kind: ForgeError['kind']): Answer => ({ plugin: named, response: refused(kind) });
  const forge = access(
    request => {
      if (request.op === 'pr.of-commit') {
        const { commit } = request;
        const held = commits[commit];
        if (typeof held === 'string') return failed(held);
        const value = held
          ? { kind: 'known' as const, repo, commit, pull_requests: held }
          : { kind: 'unknown_commit' as const, repo, commit };
        return answered({ op: 'pr.of-commit', value });
      }
      if (request.op !== 'pr.view' || request.selector.kind !== 'head')
        throw new Error(`unexpected ${request.op}`);
      const held = request.selector.state === 'any' ? holds.newest : holds.open;
      if (typeof held === 'string') return failed(held);
      return answered({ op: 'pr.view', value: held ? { pr: held, title: '', body: '' } : null });
    },
    { discover: async () => discoveryOf(served) }
  );
  return { ...forge, read: forge.openBranch() };
}

test('a branch read asks as the project for the open one, each commit, then the newest ended one', async () => {
  const other = 'd'.repeat(40);
  const forge = forgeWith({
    commits: { [COMMIT]: [pull(2, 'merged', { head: 'published' })], [other]: [] },
    newest: pull(3, 'closed'),
  });
  expect(await forge.read({ ...topic, commits: [COMMIT, other] })).toEqual({
    state: 'none_open',
    ended: [
      { state: 'merged', headSha: '2'.repeat(40) },
      { state: 'closed', headSha: '3'.repeat(40) },
    ],
    commits: { kind: 'answered', unknown: false },
  });
  // No head repository is named, so a pull request from a fork is found too. The open one is
  // asked for on its own, since a newer closed one would hide it from a read of any state.
  const selector = { kind: 'head', repo, head: 'topic' } as const;
  expect(forge.requests.map(({ operationId: _id, ...request }) => request)).toEqual([
    { op: 'resolve', remote: topic.remote },
    { op: 'pr.view', selector },
    { op: 'pr.of-commit', repo, commit: COMMIT },
    { op: 'pr.of-commit', repo, commit: other },
    { op: 'pr.view', selector: { ...selector, state: 'any' } },
  ]);
  expect(forge.as).toEqual(
    Array.from({ length: 4 }, () => ['project-1', undefined, ['PULLS_TOKEN']])
  );
  // Without `appRefresh`, dispatch refreshes an App's token through the host's `gh`, which an
  // App-only server does not have.
  const asProject = { env: { PULLS_TOKEN: 'project' }, appRefresh: true };
  expect(forge.asked).toEqual([
    { op: 'resolve' },
    { op: 'pr.view', ...asProject },
    { op: 'pr.of-commit', ...asProject },
    { op: 'pr.of-commit', ...asProject },
    { op: 'pr.view', ...asProject },
  ]);
});

test('an open pull request ends the read: by branch, by commit, or in another repository', async () => {
  const elsewhere = { repo: { ...repo, path: 'upstream/app' } };
  const byBranch = forgeWith({ open: pull(7, 'open') });
  expect(await byBranch.read(topic)).toEqual({ state: 'open', url: URL7 });
  expect(byBranch.requests).toHaveLength(2);

  // The branch lookup finds neither: the pull request was opened from a branch of another name.
  const published = { head: 'published' };
  for (const held of [pull(7, 'open', published), pull(7, 'open', { ...published, ...elsewhere })])
    expect(
      await forgeWith({ commits: { [COMMIT]: [pull(2, 'merged'), held] } }).read(topic)
    ).toEqual({ state: 'open', url: URL7 });
  // One tip's open pull request counts although the forge does not have the other tip.
  expect(
    await forgeWith({ commits: { [COMMIT]: [pull(7, 'open', published)] } }).read({
      ...topic,
      commits: ['e'.repeat(40), COMMIT],
    })
  ).toEqual({ state: 'open', url: URL7 });
  // A merge into another repository, or one without its head commit, proves nothing here.
  const unproven = [pull(2, 'merged', elsewhere), pull(3, 'merged', { head_revision: null })];
  expect(await forgeWith({ commits: { [COMMIT]: unproven } }).read(topic)).toMatchObject({
    state: 'none_open',
    ended: [],
  });
});

test('a commit the forge does not have is told from one without a pull request', async () => {
  const unknown = (held: Record<string, ForgePrRecord[]>) =>
    forgeWith({ commits: held }).read(topic);
  expect(await unknown({ [COMMIT]: [] })).toMatchObject({ commits: { unknown: false } });
  expect(await unknown({})).toMatchObject({ commits: { kind: 'answered', unknown: true } });
});

test('a plugin without the commit read answers for the open one only, and says how to update it', async () => {
  const older = { capabilities: ['pr.view', 'pr.view:any-state'], newest: pull(2, 'merged') };
  const scanned = forgeWith({ ...older, origin: 'scanned' });
  expect(await scanned.read(topic)).toEqual({
    state: 'none_open',
    ended: [],
    commits: {
      kind: 'unsupported',
      reason: expect.stringContaining('archon plugin update coleam00/Archon/plugins/forge-github'),
    },
  });
  // It requires the head repository, and is not asked what it cannot answer.
  expect(scanned.requests.slice(1)).toEqual([
    {
      operationId: expect.any(String),
      op: 'pr.view',
      selector: { kind: 'head', repo, headRepo: repo, head: 'topic' },
    },
  ]);
  expect(await forgeWith({ ...older, open: pull(7, 'open') }).read(topic)).toEqual({
    state: 'open',
    url: URL7,
  });
  expect(await forgeWith(older).read(topic)).toMatchObject({
    commits: { reason: expect.stringContaining('Update Archon: this source checkout') },
  });
});

test.each<[string, Parameters<typeof forgeWith>[0], ForgeError['kind']]>([
  ['two open pull requests share the head', { open: 'conflict' }, 'conflict'],
  ['the commit read', { commits: { [COMMIT]: 'rate_limited' } }, 'rate_limited'],
  // The plugin declares the read, so this is a failure and not a plugin that lacks it.
  ['a declared commit read', { commits: { [COMMIT]: 'unsupported_op' } }, 'unsupported_op'],
  ['the newest by branch', { newest: 'unavailable' }, 'unavailable'],
])('a step that fails fails the read: %s', async (_step, holds, kind) => {
  expect(await forgeWith(holds).read(topic)).toMatchObject({ failure: { kind } });
});

test('only a remote no plugin claims has no forge; one a plugin might serve is a failure', async () => {
  const resolving = (answer: Answer) =>
    access(answer, { dispatch: async () => answer }).openBranch()(topic);
  const none: ForgeResponse = {
    operationId: 'op',
    ok: true,
    result: { op: 'resolve', value: { kind: 'none', forge: 'none' } },
  };
  expect(await resolving({ response: none, plugin: null })).toEqual({ state: 'no_forge' });
  expect(await resolving({ response: none, plugin: named })).toMatchObject({
    failure: { message: expect.stringContaining('forge plugin pulls') },
  });
  // A plugin that failed its handshake answers for no host, so dispatch names none either.
  expect(await resolving({ response: refused('process_failed'), plugin: null })).toMatchObject({
    failure: { kind: 'process_failed' },
  });

  // A local path has no host, so a broken plugin config says nothing about it.
  const broken = access(answered({ op: 'pr.view', value: null }), {
    discover: () => Promise.reject(new PluginDiscoveryError('process_failed', 'broken')),
  });
  expect(await broken.openBranch()({ ...topic, remote: '/srv/app.git' })).toEqual({
    state: 'no_forge',
  });
});

/** The read of `remote` through dispatch itself, with `served` as the only plugin. */
function unclaimed(remote: string, served?: object) {
  const only = discoveryOf(served, []);
  return access(
    { plugin: null, response: refused('forge_error') },
    {
      env: { GITHUB_URL: 'https://ghe.test' },
      discover: async () => only,
      dispatch: request => dispatchForge(request, { discovery: only, env: {} }),
    }
  ).openBranch()({ ...topic, remote });
}

test.each([
  'https://github.com/acme/app.git',
  'https://token@github.com/acme/app.git',
  'https://www.github.com/acme/app.git',
  'git@github.com:acme/app.git',
  'ssh://git@ssh.github.com:443/acme/app.git',
  'ssh://git@github.com:22/acme/app.git',
  'ssh://git@ghe.test:2222/acme/app.git',
  'git@ghe.test:acme/app.git',
])(
  'a GitHub remote without a plugin is kept with the command that installs it: %s',
  async remote => {
    const answer = await unclaimed(remote);
    expect(answer).toMatchObject({
      failure: {
        kind: 'no_plugin_for_host',
        message: expect.stringContaining('archon plugin add coleam00/Archon/plugins/forge-github'),
      },
    });
    expect(JSON.stringify(answer)).not.toContain('token');
  }
);

test.each([
  ['git@ghe.test:acme/app.git', 'Map ghe.test to the plugin pulls under `forge.hosts`'],
  ['ssh://git@ghe.test:2222/acme/app.git', 'an SSH remote on it without a port'],
  ['ssh://git@github.com:22/acme/app.git', 'Map github.com to the plugin pulls'],
  ['ssh://git@github.com:2222/acme/app.git', 'Use an HTTPS remote on github.com'],
  ['https://www.github.com/acme/app.git', 'Use an HTTPS remote on github.com'],
])(
  'a GitHub remote the installed plugin does not claim says what to change: %s',
  async (remote, step) => {
    expect(await unclaimed(remote, plugin)).toMatchObject({
      failure: { message: expect.stringContaining(step) },
    });
  }
);

test('a plain Git server has no forge, with or without the GitHub plugin', async () => {
  for (const served of [undefined, plugin])
    expect(await unclaimed('git@git.test:acme/app.git', served)).toEqual({ state: 'no_forge' });
});

test('a remote with an SSH port on a host a plugin serves is a failure, so Git alone does not decide', async () => {
  const served = access(
    { plugin: null, response: refused('forge_error') },
    { dispatch: request => dispatchForge(request, { discovery, env: {} }) }
  );
  const remote = 'ssh://git@forge.test:2222/acme/app.git';
  expect(await served.openBranch()({ ...topic, remote })).toMatchObject({
    failure: { kind: 'no_plugin_for_host' },
  });
});

test('a remote that holds a token reaches the plugin without it', async () => {
  const forge = forgeWith({});
  await forge.read({ ...topic, remote: 'https://user:secret@forge.test/acme/app.git' });
  expect(forge.requests[0]).toMatchObject({ remote: 'https://forge.test/acme/app.git' });
});

test.each<[ForgeError['kind'], string | undefined, string]>([
  ['no_credential', 'Set PULLS_TOKEN.', 'raw output. Set PULLS_TOKEN.'],
  [
    'unsupported_op',
    undefined,
    'raw output. Update Archon: this source checkout runs plugin pulls 1',
  ],
  ['timeout', undefined, 'raw output'],
])(
  'a branch read that ends in %s says so, with the next step the forge has',
  async (kind, remedy, message) => {
    const response = refused(kind);
    const answer = await access({ response, plugin: named, remedy }).openBranch()(topic);
    expect(answer).toEqual({ failure: { kind, message: expect.stringContaining(message) } });
  }
);

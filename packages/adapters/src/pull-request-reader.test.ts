import { expect, test } from 'bun:test';
import { PluginDiscoveryError, type PluginDiscovery } from '@archon/forge/discovery';
import type { ForgeError, ForgeRequest, ForgeResponse } from '@archon/forge/operations';
import { setLogSink } from '@archon/paths';
import {
  openBranchPullRequestReads,
  openPullRequestReads,
  type PullRequestAccess,
} from './pull-request-reader';

const URL7 = 'https://forge.test/acme/app/pull/7';
const REMOTE = 'git@forge.test:acme/app.git';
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
const named = { name: 'pulls', version: '1' };

/** A forge that resolves the URL and answers `pr.view` with `viewed`; it records what it was asked. */
function access(viewed: Awaited<ReturnType<Dispatch>>, over: Partial<PullRequestAccess> = {}) {
  const asked: { op: string; env: NodeJS.ProcessEnv | undefined }[] = [];
  const requests: ForgeRequest[] = [];
  const as: unknown[] = [];
  let searches = 0;
  const value: PullRequestAccess = {
    discover: async () => {
      searches += 1;
      return discovery;
    },
    dispatch: async (request: ForgeRequest, options) => {
      asked.push({ op: request.op, env: options.credentialEnv });
      requests.push(request);
      if (request.op !== 'resolve') return viewed;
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
    { op: 'pr.view', env: { PULLS_TOKEN: 'project' } },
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
        await forge.openBranch()(REMOTE, 'topic', 'project-1'),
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

/** What dispatch returns for `pr.view`: the pull request `url`, or none. */
function viewed(url: string | null): Awaited<ReturnType<Dispatch>> {
  const value = url === null ? null : { pr: { url, state: 'open' } };
  const response = { operationId: 'op', ok: true, result: { op: 'pr.view', value } };
  return { plugin: named, response: response as ForgeResponse };
}

test('a branch read asks as the project for the open pull request only, over one plugin search', async () => {
  const forge = access(viewed(URL7));
  const read = forge.openBranch();
  expect(await read(REMOTE, 'topic', 'project-1')).toEqual({ state: 'open', url: URL7 });
  await read(REMOTE, 'other', 'project-1');
  expect(forge.searches()).toBe(1);
  await forge.openBranch()(REMOTE, 'topic', 'project-1');
  expect(forge.searches()).toBe(2);

  expect(forge.as[0]).toEqual(['project-1', undefined, ['PULLS_TOKEN']]);
  expect(forge.asked.slice(0, 2)).toEqual([
    { op: 'resolve', env: undefined },
    { op: 'pr.view', env: { PULLS_TOKEN: 'project' } },
  ]);
  // No `state`: a merged pull request is not asked for, so it can prove nothing.
  expect(forge.requests[1]).toEqual({
    op: 'pr.view',
    operationId: expect.any(String),
    selector: { kind: 'head', repo, headRepo: repo, head: 'topic' },
  });

  expect(await access(viewed(null)).openBranch()(REMOTE, 'topic', 'project-1')).toEqual({
    state: 'none',
  });
});

test('only a remote no plugin claims has no forge; one a plugin might serve is a failure', async () => {
  const resolving = (answer: Awaited<ReturnType<Dispatch>>, remote = REMOTE) => {
    const forge = access(viewed(null), { dispatch: async () => answer });
    return forge.openBranch()(remote, 'topic', 'project-1');
  };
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
  const broken = access(viewed(null), {
    discover: () => Promise.reject(new PluginDiscoveryError('process_failed', 'broken')),
  });
  expect(await broken.openBranch()('/srv/app.git', 'topic', 'project-1')).toEqual({
    state: 'no_forge',
  });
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
    const answer = await access({ response, plugin: named, remedy }).openBranch()(
      REMOTE,
      'topic',
      'project-1'
    );
    expect(answer).toEqual({ failure: { kind, message: expect.stringContaining(message) } });
  }
);

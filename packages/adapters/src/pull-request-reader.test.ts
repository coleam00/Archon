import { expect, test } from 'bun:test';
import { PluginDiscoveryError, type PluginDiscovery } from '@archon/forge/discovery';
import type { ForgeRequest, ForgeResponse } from '@archon/forge/operations';
import { setLogSink } from '@archon/paths';
import { openPullRequestReads, type PullRequestAccess } from './pull-request-reader';

const URL7 = 'https://forge.test/acme/app/pull/7';
const repo = { host: 'forge.test', path: 'acme/app' };
const plugin = {
  metadata: { name: 'pulls', forge: 'github', token_env: ['PULLS_TOKEN'], capabilities: [] },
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

/** A forge that resolves the URL and answers `pr.view` with `viewed`; it records what it was asked. */
function access(viewed: Awaited<ReturnType<Dispatch>>, over: Partial<PullRequestAccess> = {}) {
  const asked: { op: string; env: NodeJS.ProcessEnv | undefined }[] = [];
  const as: unknown[] = [];
  let searches = 0;
  const value: PullRequestAccess = {
    discover: async () => {
      searches += 1;
      return discovery;
    },
    dispatch: async (request: ForgeRequest, options) => {
      asked.push({ op: request.op, env: options.credentialEnv });
      if (request.op !== 'resolve') return viewed;
      const { operationId } = request;
      const subject = { kind: 'pr' as const, number: 7 };
      const named = { name: 'pulls', version: '1' };
      return {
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
  return { open: openPullRequestReads(value), asked, as, searches: () => searches };
}

const refused = (kind: 'no_credential' | 'process_failed', exitCode?: number): ForgeResponse => ({
  operationId: 'op',
  ok: false,
  error: { kind, message: 'raw output', ...(exitCode === undefined ? {} : { exitCode }) },
});

test('a read asks as the waiting project, with no user, and one pass searches for plugins once', async () => {
  const forge = access({ response: refused('no_credential'), remedy: 'Set PULLS_TOKEN.' });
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
  const answered = { response: refused('process_failed', 3) };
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
      const answer = await access(answered, over).open()(URL7, 'project-1');
      expect(answer).toMatchObject({ failure: { kind, message: expect.stringContaining(label) } });
      expect(JSON.stringify(answer)).not.toMatch(/ghp_secret|raw output/);
    }
  } finally {
    setLogSink(previous);
  }
  expect(logged).toEqual([]);
});

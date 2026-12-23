import { unusedOperatorDeps } from '@archon/core/test/operator-deps';
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebhookEvent } from './types';
import { setLogSink } from '@archon/paths';
import { removeTempTree } from '@archon/paths/test-utils';
import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers/in-process';

const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-forge-assistant-')));
const originalArchonHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;
const originalAllowedUsers = process.env.GITHUB_ALLOWED_USERS;
const originalGitEnv = {
  GH_TOKEN: process.env.GH_TOKEN,
  GITHUB_TOKEN: process.env.GITHUB_TOKEN,
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
};
const gitConfig = join(root, 'gitconfig');
await writeFile(gitConfig, '');
Object.assign(process.env, {
  GH_TOKEN: '',
  GITHUB_TOKEN: '',
  GIT_CONFIG_GLOBAL: gitConfig,
  GIT_CONFIG_NOSYSTEM: '1',
});
process.env.ARCHON_HOME = join(root, 'home');
process.env.DATABASE_URL = '';
process.env.GITHUB_ALLOWED_USERS = '';
await mkdir(process.env.ARCHON_HOME);
await writeFile(join(process.env.ARCHON_HOME, 'config.yaml'), 'defaultAssistant: pi\n');

const posted: string[] = [];
beforeEach(() => {
  posted.length = 0;
});
// Only GitHub transport is fake; project registration, configuration and conversation
// persistence use the real implementations. The lock stops before model execution.
mock.module('@octokit/rest', () => ({
  Octokit: class {
    rest = {
      repos: { get: async () => ({ data: { default_branch: 'main' } }) },
      issues: {
        listComments: async () => ({ data: [] }),
        createComment: async ({ body }: { body: string }) => {
          posted.push(body);
          return { data: {} };
        },
      },
    };
  },
}));

const { setPlatformPolicies } = await import('@archon/core/platforms/registry');
setPlatformPolicies([]);
// The host registers providers before loading configuration.
registerBuiltinProviders();
registerCommunityProviders();
const { registerRepository } = await import('@archon/core');
const { closeDatabase, getDatabase } = await import('@archon/core/db/connection');
const { getCodebase, listCodebases } = await import('@archon/core/db/codebases');
const { getConversationByPlatformId } = await import('@archon/core/db/conversations');
const { GitHubAdapter } = await import('./adapter');
const { getOrCreateCodebaseForRepo } = await import('./registration');
const { githubPluginMetadata } = await import('./operations');
const { clearRemoteAliasSource, setRemoteAliasSource } = await import(
  '@archon/core/services/remote-aliases'
);

const repository = join(root, 'repository');
await mkdir(join(repository, '.archon'), { recursive: true });
await writeFile(join(repository, '.archon', 'config.yaml'), 'assistant: codex\n');
expect(await Bun.spawn(['git', 'init', '-q', repository]).exited).toBe(0);
expect(
  await Bun.spawn([
    'git',
    '-C',
    repository,
    'remote',
    'add',
    'origin',
    'https://github.com/example/repo',
  ]).exited
).toBe(0);
const registration = await registerRepository(repository);
const adapter = new GitHubAdapter(
  { kind: 'pat', token: 'unused' },
  'test-secret',
  {
    acquireLock: async () => ({ status: 'started' as const, turnId: 'turn-1' }),
  },
  unusedOperatorDeps
);

afterAll(async () => {
  await closeDatabase();
  await removeTempTree(root);
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  if (originalAllowedUsers === undefined) delete process.env.GITHUB_ALLOWED_USERS;
  else process.env.GITHUB_ALLOWED_USERS = originalAllowedUsers;
  for (const [key, value] of Object.entries(originalGitEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function deliver(number: number, repo = 'repo'): Promise<void> {
  const event = {
    action: 'created',
    repository: {
      name: repo,
      full_name: `example/${repo}`,
      owner: { login: 'example' },
      html_url: `https://github.com/example/${repo}`,
      default_branch: 'main',
    },
    issue: {
      number,
      title: 'Test issue',
      body: '',
      labels: [],
      state: 'open',
      user: { login: 'operator' },
    },
    comment: { body: '@Archon run it', user: { login: 'operator' } },
    sender: { login: 'operator' },
  } satisfies WebhookEvent;
  await adapter.handleWebhook(event, `delivery-${String(number)}`, 'issue_comment');
}

/** The error records logged while `work` runs, as written to the log. */
async function loggedErrors(work: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const previous = setLogSink(line => void lines.push(line));
  try {
    await work();
  } finally {
    setLogSink(previous);
  }
  return lines.filter(line => (JSON.parse(line) as { level: number }).level >= 50);
}

test('a new forge conversation resolves repository configuration before persisting its provider', async () => {
  expect((await getCodebase(registration.codebaseId))?.ai_assistant_type).toBeNull();
  await deliver(1);
  expect(await getConversationByPlatformId('github', 'example/repo#1')).toMatchObject({
    codebase_id: registration.codebaseId,
    ai_assistant_type: 'codex',
    cwd: repository,
  });
});

test('a new forge conversation preserves an explicit project choice over repository configuration', async () => {
  await getDatabase().query(
    'UPDATE remote_agent_codebases SET ai_assistant_type = $1 WHERE id = $2',
    ['claude', registration.codebaseId]
  );
  await deliver(2);
  expect(await getConversationByPlatformId('github', 'example/repo#2')).toMatchObject({
    codebase_id: registration.codebaseId,
    ai_assistant_type: 'claude',
  });
});

test("a mention reaches the project registered from the forge's alternate SSH address", async () => {
  const checkout = join(root, 'alternate');
  const git = async (...args: string[]): Promise<void> => {
    expect(await Bun.spawn(['git', ...args]).exited).toBe(0);
  };
  await git('init', '-q', checkout);
  const remote = 'ssh://git@ssh.github.com:443/acme/widgets.git';
  await git('-C', checkout, 'remote', 'add', 'origin', remote);
  setRemoteAliasSource(async () => githubPluginMetadata.remoteAliases ?? {});
  try {
    const registered = await registerRepository(checkout);
    const before = await listCodebases();

    const mentioned = await getOrCreateCodebaseForRepo('https://github.com', 'acme', 'widgets');

    expect(mentioned).toMatchObject({
      codebase: { id: registered.codebaseId },
      repoPath: checkout,
      isNew: false,
    });
    expect(await listCodebases()).toEqual(before);
  } finally {
    clearRemoteAliasSource();
  }
});

test('a mention whose project cannot be told is answered on the thread and creates no project', async () => {
  const before = await listCodebases();
  setRemoteAliasSource(async () => {
    throw new Error('discovery:github: /srv/plugins/forge-github: metadata handshake failed');
  });
  let errors: string[];
  try {
    errors = await loggedErrors(() => deliver(3));
  } finally {
    clearRemoteAliasSource();
  }
  expect(posted).toHaveLength(1);
  expect(posted[0]).toContain(
    'Archon cannot tell which project this repository belongs to, because its forge plugins could not be read. The server log has the details.'
  );
  expect(posted[0]).not.toContain('/srv/plugins');
  expect(posted[0]).not.toContain('metadata handshake failed');
  expect(errors.filter(line => line.includes('github.project_lookup_failed'))).toEqual([
    expect.stringContaining('/srv/plugins/forge-github'),
  ]);
  expect(await listCodebases()).toEqual(before);
});

// With a token the clone's command line holds the credential helper, whose text once erased the cause.
test.each([
  { mode: 'without a token', number: 4, token: '' },
  { mode: 'with a token', number: 5, token: 'ghp_clone_failure_token' },
])(
  'a mention whose clone fails is answered once with the cause, $mode',
  async ({ number, token }) => {
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response('down', { status: 500 }),
    });
    await writeFile(
      gitConfig,
      `[url "http://127.0.0.1:${String(server.port)}/"]\n\tinsteadOf = https://github.com/\n`
    );
    process.env.GH_TOKEN = token;
    let errors: string[];
    try {
      errors = await loggedErrors(() => deliver(number, `down-${String(number)}`));
    } finally {
      process.env.GH_TOKEN = '';
      await writeFile(gitConfig, '');
      await server.stop(true);
    }
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain(
      `Failed to clone example/down-${String(number)}: The requested URL returned error: 500. The server log has the details.`
    );
    expect(posted[0]).not.toContain(root);
    const [logged, ...others] = errors.filter(line =>
      line.includes('github.repository_prepare_failed')
    );
    expect(others).toEqual([]);
    expect(logged).toContain(root);
    expect(logged).toContain('The requested URL returned error: 500');
    if (token) expect([posted, errors].join()).not.toContain(token);
  }
);

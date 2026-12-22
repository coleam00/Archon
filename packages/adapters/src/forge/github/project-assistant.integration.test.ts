import { unusedOperatorDeps } from '@archon/core/test/operator-deps';
import { afterAll, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebhookEvent } from './types';
import { removeTempTree } from '@archon/paths/test-utils';
import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers/in-process';

const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-forge-assistant-')));
const originalArchonHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;
const originalAllowedUsers = process.env.GITHUB_ALLOWED_USERS;
process.env.ARCHON_HOME = join(root, 'home');
process.env.DATABASE_URL = '';
process.env.GITHUB_ALLOWED_USERS = '';
await mkdir(process.env.ARCHON_HOME);
await writeFile(join(process.env.ARCHON_HOME, 'config.yaml'), 'defaultAssistant: pi\n');

const posted: string[] = [];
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
});

async function deliver(number: number): Promise<void> {
  const event = {
    action: 'created',
    repository: {
      name: 'repo',
      full_name: 'example/repo',
      owner: { login: 'example' },
      html_url: 'https://github.com/example/repo',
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
    throw new Error('discovery:github: metadata handshake failed');
  });
  try {
    await deliver(3);
  } finally {
    clearRemoteAliasSource();
  }
  expect(posted).toHaveLength(1);
  expect(posted[0]).toContain('discovery:github: metadata handshake failed');
  expect(await listCodebases()).toEqual(before);
});

import { depsWith, operatorDepsWith, unusedOperatorDeps } from '@archon/core/test/operator-deps';
import { AppNotInstalledError } from '@archon/core/github-auth/errors';
import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import { startOperatorDeps } from '@archon/core/test/start-operator-deps';
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import type { WebhookEvent } from './types';
import type { IPlatformAdapter } from '@archon/core/types';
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
// persistence use the real implementations. The lock of `adapter` stops before the turn;
// `turnAdapter` runs it, and each of its cases fails before a model call.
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
const { handleMessage, registerRepository } = await import('@archon/core');
const { closeDatabase, getDatabase } = await import('@archon/core/db/connection');
const { getCodebase, listCodebaseClaims } = await import('@archon/core/db/codebases');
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
const turnAdapter = new GitHubAdapter(
  { kind: 'pat', token: 'unused' },
  'test-secret',
  {
    acquireLock: async (_conversationId, handler) => {
      await handler(new AbortController().signal, 'turn-1');
      return { status: 'started' as const, turnId: 'turn-1' };
    },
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

async function deliver(
  number: number,
  repo = 'repo',
  { to = adapter, text = 'run it' }: { to?: typeof adapter; text?: string } = {}
): Promise<void> {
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
    comment: { body: `@Archon ${text}`, user: { login: 'operator' } },
    sender: { login: 'operator' },
  } satisfies WebhookEvent;
  // The adapter drops a delivery id it has seen.
  await to.handleWebhook(event, crypto.randomUUID(), 'issue_comment');
}

/** `path` as a log line holds it: JSON doubles each backslash of a Windows path. */
const inLog = (path: string): string => JSON.stringify(path).slice(1, -1);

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
    const before = await listCodebaseClaims();

    const mentioned = await getOrCreateCodebaseForRepo('https://github.com', 'acme', 'widgets');

    expect(mentioned).toMatchObject({
      codebase: { id: registered.codebaseId },
      repoPath: checkout,
      isNew: false,
    });
    expect(await listCodebaseClaims()).toEqual(before);
  } finally {
    clearRemoteAliasSource();
  }
});

test('a mention whose project cannot be told is answered on the thread and creates no project', async () => {
  const before = await listCodebaseClaims();
  setRemoteAliasSource(async () => {
    throw new Error(
      `discovery:github: ${join(root, 'home', 'plugins/forge-github')}: metadata handshake failed`
    );
  });
  let errors: string[];
  try {
    errors = await loggedErrors(() => deliver(3));
  } finally {
    clearRemoteAliasSource();
  }
  expect(posted).toHaveLength(1);
  expect(posted[0]).toContain(
    `Archon cannot tell which project a remote belongs to, because the forge plugins could not be read: discovery:github: ${join('[archon-home]', 'plugins', 'forge-github')}: metadata handshake failed`
  );
  expect(posted[0]).not.toContain(root);
  expect(errors.filter(line => line.includes('github.project_lookup_failed'))).toEqual([
    expect.stringContaining(inLog(join('plugins', 'forge-github'))),
  ]);
  expect(await listCodebaseClaims()).toEqual(before);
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
    expect(posted[0]).toContain(`Failed to clone example/down-${String(number)}: `);
    expect(posted[0]).toContain('The requested URL returned error: 500');
    expect(posted[0]).not.toContain(root);
    const [logged, ...others] = errors.filter(line =>
      line.includes('github.repository_prepare_failed')
    );
    expect(others).toEqual([]);
    expect(logged).toContain(inLog(root));
    expect(logged).toContain('The requested URL returned error: 500');
    if (token) expect([posted, errors].join()).not.toContain(token);
  }
);

const repoConfig = join(repository, '.archon', 'config.yaml');
const mention = (number: number, text?: string): Promise<void> =>
  deliver(number, 'repo', { to: turnAdapter, text });

/** What a platform nobody else can read is sent for a message in an existing conversation. */
async function privateReplies(conversationId: string, text = 'run it'): Promise<string[]> {
  const sent: string[] = [];
  const platform: IPlatformAdapter = {
    capabilities: { messagePersistence: 'core' },
    sendMessage: async (_id, message) => void sent.push(message),
    ensureThread: async id => id,
    getStreamingMode: () => 'batch',
    getPlatformType: () => 'github',
    start: async () => {},
    stop: () => {},
  };
  await handleMessage(platform, conversationId, text, {
    operatorDeps: unusedOperatorDeps,
    actor: { kind: 'operator' },
  });
  return sent;
}

/** The project's config file as a thread shows it. */
const shownConfig = join('[project]', '.archon', 'config.yaml');

test.each([
  {
    problem: 'an invalid worktree value',
    yaml: 'worktree:\n  baseBranch: 5\n',
    reason: `Invalid worktree config in '${shownConfig}': worktree.baseBranch: Invalid input`,
  },
  {
    problem: 'an unclosed quote',
    yaml: 'assistant: "codex\n',
    reason: `'${shownConfig}' is not valid YAML (`,
  },
  {
    // The parser's reason contains "token".
    problem: 'a nested mapping on one line',
    yaml: 'a: b: c\n',
    reason: `'${shownConfig}' is not valid YAML (`,
  },
])(
  'a mention on a repository config with $problem names the file and the reason, not the path',
  async ({ yaml, reason }) => {
    // Bind the conversation first: its first mention reads the same file earlier.
    await deliver(20);
    await writeFile(repoConfig, yaml);
    try {
      const errors = await loggedErrors(() => mention(20));
      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain(reason);
      expect(posted[0]).not.toContain(root);
      expect(errors.filter(line => line.includes('orchestrator_message_failed'))).toEqual([
        expect.stringContaining(inLog(repoConfig)),
      ]);

      for (const command of ['/workflow list', '/workflow run x', '/workflow reload']) {
        posted.length = 0;
        await mention(20, command);
        expect(posted).toHaveLength(1);
        expect(posted[0]).toContain(reason);
        expect(posted[0]).not.toContain(root);
      }
    } finally {
      await writeFile(repoConfig, 'assistant: codex\n');
    }
  }
);

test('a first mention on a repository with a bad config names the file and the setting', async () => {
  await getDatabase().query(
    'UPDATE remote_agent_codebases SET ai_assistant_type = NULL WHERE id = $1',
    [registration.codebaseId]
  );
  await writeFile(repoConfig, 'worktree:\n  baseBranch: 5\n');
  try {
    await mention(21);
  } finally {
    await writeFile(repoConfig, 'assistant: codex\n');
  }
  expect(posted).toHaveLength(1);
  expect(posted[0]).toContain(`'${shownConfig}': worktree.baseBranch`);
  expect(posted[0]).not.toContain(root);
});

test('a private platform is still sent the full config error', async () => {
  await deliver(23);
  await writeFile(repoConfig, 'worktree:\n  baseBranch: 5\n');
  try {
    expect(await privateReplies('example/repo#23')).toEqual([
      expect.stringContaining(`Invalid worktree config in '${repoConfig}': worktree.baseBranch`),
    ]);
  } finally {
    await writeFile(repoConfig, 'assistant: codex\n');
  }
});

test('a missing checkout is answered with the next step, and its path only in private', async () => {
  await deliver(24);
  const moved = join(root, 'moved');
  const point = (path: string): Promise<unknown> =>
    getDatabase().query('UPDATE remote_agent_codebases SET default_cwd = $1 WHERE id = $2', [
      path,
      registration.codebaseId,
    ]);
  await rename(repository, moved);
  await point(moved);
  try {
    // The conversation keeps the checkout it was bound to.
    await mention(24);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain('working directory no longer exists');
    expect(posted[0]).toContain('/setproject <name>');
    expect(posted[0]).not.toContain(root);
    expect(await privateReplies('example/repo#24')).toEqual([
      expect.stringContaining(`\`${repository}\``),
    ]);

    // The step the reply names answers without the path too.
    posted.length = 0;
    await mention(24, `/setproject ${registration.codebaseId}`);
    expect(posted).toEqual([expect.stringContaining('Project set to')]);
    expect(posted[0]).not.toContain(root);
  } finally {
    await rename(moved, repository);
    await point(repository);
  }
});

test('a missing project directory is answered with what to do, and its path only in private', async () => {
  await deliver(25);
  // A mention saves a checkout on the conversation, so the turn is called without one.
  await getDatabase().query(
    'UPDATE remote_agent_conversations SET cwd = NULL WHERE platform_conversation_id = $1',
    ['example/repo#25']
  );
  const moved = join(root, 'moved');
  await rename(repository, moved);
  try {
    await handleMessage(turnAdapter, 'example/repo#25', 'run it', {
      operatorDeps: unusedOperatorDeps,
      actor: { kind: 'operator' },
    });
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain('project directory no longer exists');
    expect(posted[0]).toContain(`archon project move --project ${registration.codebaseId}`);
    expect(posted[0]).toContain('/setproject <name>');
    expect(posted[0]).not.toContain(root);
    expect(await privateReplies('example/repo#25')).toEqual([
      expect.stringContaining(`\`${repository}\``),
    ]);
  } finally {
    await rename(moved, repository);
  }
});

test('commands that read workflows through a live worktree say the project directory is gone', async () => {
  await deliver(26);
  const conversationId = 'example/repo#26';
  const worktree = join(root, 'worktree');
  const git = async (...args: string[]): Promise<void> => {
    expect(await Bun.spawn(['git', '-C', repository, ...args]).exited).toBe(0);
  };
  const author = ['-c', 'user.name=test', '-c', 'user.email=test@example.com'];
  await git(...author, 'commit', '-q', '--allow-empty', '-m', 'initial');
  await git('worktree', 'add', '-q', '--detach', worktree);
  await getDatabase().query(
    'UPDATE remote_agent_conversations SET cwd = $1 WHERE platform_conversation_id = $2',
    [worktree, conversationId]
  );
  const moved = join(root, 'moved');
  await rename(repository, moved);
  try {
    for (const command of [
      '/workflow run hello',
      '/workflow list',
      '/workflow reload',
      '/commands',
    ]) {
      posted.length = 0;
      await handleMessage(turnAdapter, conversationId, command, {
        operatorDeps: unusedOperatorDeps,
        actor: { kind: 'operator' },
      });
      expect(posted).toEqual([expect.stringContaining('project directory no longer exists')]);
      expect(posted[0]).toContain(`archon project move --project ${registration.codebaseId}`);
      expect(posted[0]).not.toContain(root);
      expect(await privateReplies(conversationId, command)).toEqual([
        expect.stringContaining(`\`${repository}\``),
      ]);
    }
  } finally {
    await rename(moved, repository);
  }
});

test('a posted comment hides the folders of this server, whoever wrote it', async () => {
  const text = `Fixed ${repository}/src/a.ts; notes in ${root}/home/plan.md and ${join(homedir(), 'notes.md')}, sibling ${repository}-old/x, token ghp_posted_token`;
  process.env.GH_TOKEN = 'ghp_posted_token';
  try {
    await turnAdapter.sendMessage('example/repo#30', text);
  } finally {
    process.env.GH_TOKEN = '';
  }
  expect(posted[0]).toStartWith(
    `Fixed [project]/src/a.ts; notes in [archon-home]/plan.md and [home]${sep}notes.md, sibling ${repository}-old/x, token [REDACTED]`
  );
});

test('a comment is still posted, with known folders hidden, when the projects cannot be read', async () => {
  await turnAdapter.sendMessage('example/repo#30', 'before');
  const renameTable = (from: string, to: string): Promise<unknown> =>
    getDatabase().query(`ALTER TABLE ${from} RENAME TO ${to}`);
  await renameTable('remote_agent_codebases', 'codebases_away');
  try {
    await turnAdapter.sendMessage('example/repo#30', `See ${repository}/a.ts`);
  } finally {
    await renameTable('codebases_away', 'remote_agent_codebases');
  }
  expect(posted[1]).toStartWith('See [project]/a.ts');
});

/** What is posted for `text` while `key` has `value` in the process's env. */
async function postedWith(key: string, value: string, text: string): Promise<string> {
  const before = process.env[key];
  process.env[key] = value;
  try {
    await turnAdapter.sendMessage('example/repo#30', text);
  } finally {
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
  }
  return posted[0];
}

test.skipIf(process.platform === 'win32')(
  'a comment is still posted when the real path of the Archon home cannot be read',
  async () => {
    const loop = join(root, 'loop');
    await symlink(loop, loop);
    expect(await postedWith('ARCHON_HOME', loop, `See ${loop}/a`)).toStartWith(
      'See [archon-home]/a'
    );
  }
);

test("in Docker a repository's own .archon folder is posted as written", async () => {
  const text = `<repoRoot>/.archon/workflows/ in ${repository}/.archon/config.yaml`;
  expect(await postedWith('ARCHON_DOCKER', 'true', text)).toStartWith(
    '<repoRoot>/.archon/workflows/ in [project]/.archon/config.yaml'
  );
});

test('/status and a workflow that does not load name no server path on a thread', async () => {
  await deliver(31);
  const files = [
    join(repository, '.archon/scripts/dup.ts'),
    join(repository, '.archon/scripts/dup.py'),
    join(repository, '.archon/workflows/dupflow.yaml'),
  ];
  await mkdir(join(repository, '.archon/scripts'));
  await mkdir(join(repository, '.archon/workflows'));
  await writeFile(files[0], '');
  await writeFile(files[1], '');
  await writeFile(
    files[2],
    'name: dupflow\ndescription: d\nnodes:\n  - id: a\n    script: dup\n    runtime: bun\n'
  );
  try {
    // The engine names the two scripts in the order the file system lists them.
    for (const [command, shown] of [
      ['/status', 'Working Directory: [project]'],
      ['/workflow list', 'found "[project]/.archon/scripts/dup.'],
      ['/workflow reload', 'found "[project]/.archon/scripts/dup.'],
      ['/workflow run dupflow', 'Fix the problem and try again.'],
    ]) {
      posted.length = 0;
      await mention(31, command);
      expect(posted).toEqual([expect.stringContaining(shown)]);
      expect(posted[0]).not.toContain(root);
      expect((await privateReplies('example/repo#31', command)).join()).toContain(repository);
    }
  } finally {
    await removeTempTree(join(repository, '.archon/scripts'));
    await removeTempTree(join(repository, '.archon/workflows'));
  }
});

test('a missing App install keeps its install link when the repository name holds "token"', async () => {
  await deliver(33);
  const operatorDeps = operatorDepsWith({
    nodeSessions: depsWith<OperatorDeps['nodeSessions']>(
      {
        distinctUsers: () => {
          throw new AppNotInstalledError('acme', 'token-service', 'archon');
        },
      },
      'node session dep'
    ),
  });
  await handleMessage(turnAdapter, 'example/repo#33', 'run it', {
    operatorDeps,
    actor: { kind: 'user', userId: 'user-1' },
  });
  expect(posted).toEqual([
    expect.stringContaining('https://github.com/apps/archon/installations/new'),
  ]);
});

// Built from parts, so no scanner takes this file for a leak.
const tail = 'aB3dE5gH7jK9mN1pQ2rS'.repeat(5);
test.each([
  ['Anthropic API', `sk-ant-api03-${tail.slice(0, 93)}AA`],
  ['Claude Code login', `sk-ant-oat01-${tail.slice(0, 95)}`],
  ['OpenAI project', `sk-proj-${tail}_-${tail.slice(0, 54)}`],
  ['older OpenAI', `sk-${tail.slice(0, 48)}`],
  ['Codex ChatGPT login', `eyJ${tail.slice(0, 40)}.eyJ${tail}.${tail.slice(0, 86)}`],
  ['GitHub personal', `ghp_${tail.slice(0, 36)}`],
  ['GitHub fine-grained', `github_pat_${tail.slice(0, 22)}_${tail.slice(0, 59)}`],
  ['GitHub installation', `ghs_123456_eyJ${tail}.eyJ${tail}.${tail.slice(0, 86)}`],
  ['Slack bot', `xoxb-123456789012-1234567890123-${tail.slice(0, 24)}`],
  ['Slack app-level', `xapp-1-A0123456789-1234567890123-${tail.slice(0, 64)}`],
  ['Google API', `AIza${tail.slice(0, 35)}`],
  ['newer Google API', `AQ.Ab${tail.slice(0, 48)}`],
  ['AWS access', `AKIA${'ABCD2345'.repeat(2)}`],
  ['private', `-----BEGIN PRIVATE KEY-----\n${tail.slice(0, 64)}\n-----END PRIVATE KEY-----`],
])(
  'an error that repeats a full %s key Archon does not know is posted without it',
  async (_kind, key) => {
    await deliver(34);
    const operatorDeps = operatorDepsWith({
      nodeSessions: depsWith<OperatorDeps['nodeSessions']>(
        {
          distinctUsers: () => {
            throw new Error(`gateway refused token "${key}" at commit cc710335c270`);
          },
        },
        'node session dep'
      ),
    });
    await handleMessage(turnAdapter, 'example/repo#34', 'run it', {
      operatorDeps,
      actor: { kind: 'user', userId: 'user-1' },
    });
    expect(posted).toEqual([
      expect.stringContaining('gateway refused token "[REDACTED]" at commit cc710335c270'),
    ]);
  }
);

test('a refused start keeps its cause and next step on a thread, without the server path', async () => {
  await deliver(32);
  const codebase = await getCodebase(registration.codebaseId);
  const conversation = await getConversationByPlatformId('github', 'example/repo#32');
  if (!codebase || !conversation) throw new Error('the mention stored no conversation');
  const { deps } = startOperatorDeps(codebase, conversation, {
    status: 'refused',
    refusal: {
      reason: 'launch_preparation_failed',
      problem: `Cannot create worktree at ${root}/home/workspaces/wt: something already occupies this path`,
    },
  });
  const workflows = join(repository, '.archon/workflows');
  await mkdir(workflows);
  await writeFile(
    join(workflows, 'hello.yaml'),
    'name: hello\ndescription: d\nnodes:\n  - id: a\n    bash: echo hi\n'
  );
  try {
    await handleMessage(turnAdapter, 'example/repo#32', '/workflow run hello', {
      operatorDeps: deps,
      actor: { kind: 'operator' },
    });
  } finally {
    await removeTempTree(workflows);
  }
  expect(posted).toEqual([
    expect.stringContaining(
      'Cannot create worktree at [archon-home]/workspaces/wt: something already occupies this path'
    ),
  ]);
  expect(posted[0]).toContain('archon trigger inspect');
});

// @archon-test-isolated
/**
 * GitHub App credentials reach every node a CLI host executes.
 *
 * GitHub is a server in this process that GITHUB_URL points at, so the real App JWT and
 * Octokit path runs. Commands run in this process. Two cases keep a child process because
 * the child's own App bootstrap is what they prove: the `--detach` child and the
 * `trigger execute` child `trigger fire` spawns. Their parents run here, with argv naming
 * the CLI entry the launcher re-runs.
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { generateKeyPairSync } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppPrivateKeyError } from '@archon/core';
import { registerGitHubAppAuthProvider } from '@archon/core/workflows/store-adapter';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { canonicalPath } from '@archon/paths/canonical-path';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  claudeDescriptor,
  clearRegistry,
  getRegisteredProviders,
  registerProvider,
} from '@archon/providers';
import { captureWorkflowCommand } from '../test-support/command';
import {
  stopDetachedTestOwner,
  waitForDetachedTestOwnerExit,
} from '../test-support/detached-owner';
import { DETACHED_RUN_OWNER_ENV } from '../utils/detached-run-control';
import { prepareWorkflowRoute } from '../routes/workflow';
import { runWorkflowContinuation } from '../routes/workflow-continuation';
import type { CliRouteContext } from '../routes/context';
import { workflowAnswerCommand, workflowResumeCommand } from './workflow-control';
import { workflowContinuationCommand } from './workflow-continuations';
import { workflowRunCommand } from './workflow-run-owned';

// The loader refuses an empty GITHUB_APP_INSTALLATION_ID, and captureCommand can only set
// keys, so an inherited value is removed for this whole (isolated) test process.
delete process.env.GITHUB_APP_INSTALLATION_ID;

const CLI_ENTRY = join(import.meta.dir, '..', 'cli.ts');
const roots: string[] = [];
const detachedRuns: { id: string; home: string; pidFile: string }[] = [];

/** The fixture the GitHub server writes to; one test runs at a time. */
let current: Fixture | undefined;
let minted = 0;
let github: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  github = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: answerGitHub });
  // The routes register host providers once per process. Mark that done here, so a route
  // called inside a capture keeps the registry the capture built.
  const { registerProviders } = await import('../routes/route-loader');
  clearRegistry();
  await registerProviders();
  clearRegistry();
});
afterAll(() => github.stop(true));

afterEach(async () => {
  current = undefined;
  const savedHome = process.env.ARCHON_HOME;
  try {
    for (const run of detachedRuns.splice(0)) {
      process.env.ARCHON_HOME = run.home;
      await stopDetachedTestOwner(run.id, run.pidFile);
    }
  } finally {
    if (savedHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = savedHome;
  }
  for (const root of roots.splice(0)) await removeTempTree(root);
});

async function answerGitHub(request: Request): Promise<Response> {
  const f = current;
  const path = new URL(request.url).pathname;
  if (!f || !request.headers.get('authorization')?.toLowerCase().startsWith('bearer '))
    return Response.json({ message: 'Unexpected GitHub request' }, { status: 401 });
  if (
    request.method === 'GET' &&
    path === '/api/v3/repos/fixture-owner/fixture-repo/installation'
  ) {
    appendFileSync(join(f.root, 'scope'), 'scoped\n');
    return Response.json({ id: 42 });
  }
  if (request.method === 'POST' && path === '/api/v3/app/installations/42/access_tokens') {
    if (f.mintFailure)
      return Response.json({ message: 'Stub installation mint refused' }, { status: 403 });
    const token = `stub-installation-${String(++minted)}`;
    writeFileSync(f.expectedTokenFile, token);
    appendFileSync(join(f.root, 'mint'), 'minted\n');
    const body = (await request.json().catch(() => ({}))) as { repositories?: string[] };
    writeFileSync(join(f.root, 'mint-repositories'), JSON.stringify(body.repositories ?? null));
    // Expires within the refresh margin, so every resolution mints again.
    const expires = new Date(Date.now() + 1000).toISOString();
    return Response.json({ token, expires_at: expires }, { status: 201 });
  }
  return Response.json({ message: 'Unexpected GitHub request' }, { status: 404 });
}

const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs1', format: 'pem' })
  .toString();
type CredentialMode = 'bot' | 'absent' | 'user' | 'scrub' | 'fallback';
interface Fixture {
  root: string;
  project: string;
  home: string;
  entry: string;
  env: NodeJS.ProcessEnv;
  ownerPidFile: string;
  expectedTokenFile: string;
  marker: string;
  mode: CredentialMode;
  deliveryMode: CredentialMode;
  mintFailure: boolean;
  codebaseId: string;
  triggerUserId: string;
}
interface RunRow {
  id: string;
  status: string;
  metadata: string;
}
function row(f: Fixture): RunRow | null {
  const database = join(f.home, 'archon.db');
  if (!existsSync(database)) return null;
  const db = new Database(database, { readonly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return db
      .query<RunRow, []>(
        'SELECT id, status, metadata FROM remote_agent_workflow_runs ORDER BY started_at DESC LIMIT 1'
      )
      .get();
  } finally {
    db.close();
  }
}

function fixtureEnvironment(mode: CredentialMode): NodeJS.ProcessEnv {
  return {
    WORKFLOW_ID: '',
    ARCHON_NODE_EXECUTION: '',
    ARCHON_USER_ID: 'app-fixture',
    GITHUB_URL: github.url.origin,
    GITHUB_APP_ID: mode === 'absent' ? '' : '123',
    GITHUB_APP_PRIVATE_KEY: mode === 'absent' ? '' : privateKey,
    GITHUB_APP_PRIVATE_KEY_PATH: '',
    GITHUB_APP_SLUG: 'archon',
    GITHUB_TOKEN: '',
    GH_TOKEN: mode === 'absent' ? 'ambient-fixture' : '',
    WEBHOOK_SECRET: '',
    TOKEN_ENCRYPTION_KEY: ['user', 'scrub', 'fallback'].includes(mode) ? 'ab'.repeat(32) : '',
    GITHUB_APP_CLIENT_ID: '',
    ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK: mode === 'fallback' ? 'true' : '',
    ARCHON_ALLOW_ORG_PROVIDER_TOKEN_FALLBACK: 'true',
  };
}

function bashCredentialCheck(mode: CredentialMode): string {
  return mode === 'scrub'
    ? '[ -z "$GH_TOKEN" ] && [ -z "$GITHUB_TOKEN" ]'
    : mode === 'absent'
      ? '[ "$GH_TOKEN" = "explicit-fixture" ] && [ "$GITHUB_TOKEN" = "explicit-fixture" ]'
      : mode === 'user'
        ? '[ "$GH_TOKEN" = "stub-user-credential" ] && [ "$GITHUB_TOKEN" = "$GH_TOKEN" ]'
        : '[ "${GH_TOKEN#stub-installation-}" != "$GH_TOKEN" ] && [ "$GITHUB_TOKEN" = "$GH_TOKEN" ]';
}

function scriptCredentialCheck(mode: CredentialMode, expectedTokenFile: string): string {
  return mode === 'scrub'
    ? '!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN'
    : mode === 'absent'
      ? "process.env.GH_TOKEN === 'explicit-fixture' && process.env.GITHUB_TOKEN === 'explicit-fixture'"
      : mode === 'user'
        ? "process.env.GH_TOKEN === 'stub-user-credential' && process.env.GITHUB_TOKEN === process.env.GH_TOKEN"
        : `process.env.GH_TOKEN === require('node:fs').readFileSync(${JSON.stringify(expectedTokenFile)}, 'utf8') && process.env.GITHUB_TOKEN === process.env.GH_TOKEN`;
}

function expectedAiCredential(f: Fixture): string {
  switch (f.deliveryMode) {
    case 'user':
      return 'stub-user-credential';
    case 'scrub':
      return '';
    case 'absent':
      return 'explicit-fixture';
    default:
      return readFileSync(f.expectedTokenFile, 'utf8');
  }
}

/** Replace the claude registration with one that checks the credentials an AI node got. */
function useFakeClaude(f: Fixture): void {
  const registrations = getRegisteredProviders();
  clearRegistry();
  for (const registration of registrations) {
    if (registration.id !== 'claude') {
      registerProvider(registration);
      continue;
    }
    registerProvider({
      ...registration,
      factory: () => ({
        getType: () => claudeDescriptor.id,
        getCapabilities: () => claudeDescriptor.capabilities,
        checkCredential: async () => ({ state: 'not_checked', source: 'native' }),
        listModels: async () => ({ state: 'unsupported' }),
        async *sendQuery(_prompt, _cwd, _session, options) {
          const expected = expectedAiCredential(f);
          if (options?.env?.GH_TOKEN !== expected || options?.env?.GITHUB_TOKEN !== expected)
            throw new Error('AI credential delivery failed');
          if (
            f.deliveryMode !== 'absent' &&
            !['GH_TOKEN', 'GITHUB_TOKEN'].every(key => options?.protectedEnvKeys?.includes(key))
          )
            throw new Error('Injected credentials unprotected');
          appendFileSync(f.marker, 'ai\n');
          yield { type: 'result', text: 'verified', sessionId: 'fixture-session' };
          yield { type: 'settled' };
        },
      }),
    });
  }
}

/** Run CLI commands in this process as the fixture's CLI host, failing on a non-zero exit. */
async function cli(
  f: Fixture,
  command: (host: WorkflowHost) => Promise<unknown>
): ReturnType<typeof captureWorkflowCommand> {
  const result = await captureWorkflowCommand(
    f.home,
    async host => {
      useFakeClaude(f);
      const code = await command(host);
      if (typeof code === 'number' && code !== 0) throw new Error(`exit code ${String(code)}`);
    },
    f.env
  );
  expect(result.output.includes('stub-installation-')).toBe(false);
  expect(result.output.includes('stub-user-credential')).toBe(false);
  return result;
}

/** `cli` for a step that must succeed; an `expect` failing inside it fails the test. */
async function cliOk(f: Fixture, command: (host: WorkflowHost) => Promise<unknown>) {
  const result = await cli(f, command);
  expect(result.status, result.output).toBe(0);
  return result;
}

/** Run `command` with argv naming the CLI entry, as the detach and trigger launchers re-run it. */
async function asCli<T>(f: Fixture, args: string[], command: () => Promise<T>): Promise<T> {
  const saved = process.argv;
  process.argv = [process.execPath, f.entry, ...args];
  try {
    return await command();
  } finally {
    process.argv = saved;
  }
}

function routeContext(f: Fixture, positionals: string[], values: Record<string, unknown>) {
  return {
    values,
    positionals,
    command: positionals[0],
    subcommand: positionals[1],
    cwd: f.project,
    effectiveCwd: f.project,
    json: values.json === true,
    detachedRunConfig: undefined,
    inheritedEnv: process.env,
    forgeTrustedEnv: process.env,
  } satisfies CliRouteContext;
}

interface FixtureOptions {
  wait?: 'event' | 'timer' | 'attention';
  fail?: boolean;
  mintFailure?: boolean;
  git?: boolean;
  repositoryUrl?: string;
  mode?: CredentialMode;
  /** A child process has no fake AI provider, so its workflow stops before the AI node. */
  ai?: boolean;
}

const WAIT_BODY: Record<NonNullable<FixtureOptions['wait']>, string> = {
  attention: '      attention: Decide\n      form: message',
  event: '      event: ready\n      deadline_ms: 60000',
  timer: '      duration_ms: 1000',
};

/** The fixture workflow: every node checks the credential it was delivered. */
function appWorkflow(f: Fixture, options: FixtureOptions): string {
  const check = bashCredentialCheck(f.deliveryMode);
  const scriptCheck = scriptCredentialCheck(f.deliveryMode, f.expectedTokenFile);
  const pause = options.wait
    ? `  - id: pause\n    depends_on: [bash]\n    wait:\n${WAIT_BODY[options.wait]}\n`
    : '';
  const refuse = options.fail
    ? '  - id: refuse\n    depends_on: [bash]\n    bash: test -f allow\n'
    : '';
  let scriptAfter = 'bash';
  if (options.wait) scriptAfter = 'pause';
  else if (options.fail) scriptAfter = 'refuse';
  const ai =
    options.ai === false
      ? ''
      : '  - id: ai\n    depends_on: [script]\n    prompt: Verify delivery.\n';
  return `name: app
description: CLI App credential delivery
provider: claude
nodes:
  - id: bash
    bash: |
      ${check} || exit 41
      echo bash >> '${f.marker.replaceAll('\\', '/')}'
${refuse}${pause}  - id: script
    depends_on: [${scriptAfter}]
    runtime: bun
    script: |
      if (!(${scriptCheck})) throw new Error('Script credential delivery failed');
      require('node:fs').appendFileSync(${JSON.stringify(f.marker)}, 'script\\n');
${ai}`;
}

function git(args: string[], cwd?: string): void {
  expect(Bun.spawnSync(['git', ...args], { cwd }).exitCode).toBe(0);
}

function initGit(project: string): void {
  git(['init', '-q', '-b', 'main'], project);
  git(['config', 'user.name', 'Fixture'], project);
  git(['config', 'user.email', 'fixture@example.test'], project);
}

/** Commit the fixture and push it to a bare remote, so worktrees have a base to read. */
function publishGit(root: string, project: string): void {
  writeFileSync(join(project, '.gitignore'), '.worktrees/\n');
  git(['add', '.archon', '.gitignore'], project);
  git(['commit', '-qm', 'Fixture'], project);
  const remote = join(root, 'remote.git');
  git(['init', '--bare', '-q', '-b', 'main', remote]);
  git(['remote', 'add', 'origin', remote], project);
  git(['push', '-q', '-u', 'origin', 'main'], project);
}

async function fixture(options: FixtureOptions = {}): Promise<Fixture> {
  const root = await canonicalPath(mkdtempSync(join(tmpdir(), 'archon-cli-app-')));
  roots.push(root);
  let project = join(root, 'project');
  mkdirSync(join(project, '.archon/workflows'), { recursive: true });
  project = await canonicalPath(project);
  if (options.git) initGit(project);
  const mode = options.mode ?? 'bot';
  const f: Fixture = {
    root,
    project,
    home: join(root, 'home'),
    entry: join(root, 'entry.ts'),
    env: fixtureEnvironment(mode),
    ownerPidFile: join(root, 'owner.pid'),
    expectedTokenFile: join(root, 'expected-token'),
    marker: join(root, 'marker'),
    mode,
    deliveryMode: options.mintFailure ? 'absent' : mode,
    mintFailure: options.mintFailure === true,
    codebaseId: '',
    triggerUserId: '',
  };
  current = f;
  // A launched child records its PID so cleanup can stop exactly that owner.
  writeFileSync(
    f.entry,
    `import { writeFileSync } from 'node:fs';
if (process.env[${JSON.stringify(DETACHED_RUN_OWNER_ENV)}] === '1') writeFileSync(${JSON.stringify(f.ownerPidFile)}, String(process.pid));
await import(${JSON.stringify(CLI_ENTRY)});
`
  );
  writeFileSync(join(project, '.archon/workflows/app.yaml'), appWorkflow(f, options));
  writeFileSync(
    join(project, '.archon/config.yaml'),
    'assistant: claude\nenv:\n  GH_TOKEN: explicit-fixture\n  GITHUB_TOKEN: explicit-fixture\n' +
      (options.git ? 'worktree:\n  path: .worktrees\n  baseBranch: main\n' : '')
  );
  if (options.git) publishGit(root, project);
  await cliOk(f, async () => {
    const { createCodebase } = await import('@archon/core/db/codebases');
    const users = await import('@archon/core/db/users');
    const codebase = await createCodebase({
      name: 'fixture',
      default_cwd: project,
      kind: options.git ? 'repo' : 'folder',
      // On the host GITHUB_URL names: only its repositories get the App's token.
      repository_url:
        options.repositoryUrl ?? `${github.url.origin}/fixture-owner/fixture-repo.git`,
    });
    f.codebaseId = codebase.id;
    f.triggerUserId = (await users.findOrCreateUserByPlatformIdentity('cli', 'trigger-fixture')).id;
    if (mode === 'user') {
      const { saveUserGithubToken } = await import('@archon/core/db/user-github-token-store');
      const user = await users.findOrCreateUserByPlatformIdentity(
        'cli',
        'app-fixture',
        'app-fixture'
      );
      await saveUserGithubToken({
        userId: user.id,
        githubUserId: 1,
        githubLogin: 'fixture-user',
        accessToken: 'stub-user-credential',
      });
    }
  });
  return f;
}

/** Leave a run paused at its wait with a recorded origin, as a chat-started run is. */
async function pausedRun(f: Fixture): Promise<RunRow> {
  await cliOk(f, async host => {
    const { getOrCreateConversation } = await import('@archon/core/db/conversations');
    const { findOrCreateUserByPlatformIdentity } = await import('@archon/core/db/users');
    const { InProcessWorkflowEngine } = await import('@archon/workflows/in-process-engine');
    const { prepareWorkflowSource } = await import('@archon/workflows/run-source');
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    const { loadConfig } = await import('@archon/core/config/config-loader');
    const { HeadlessPlatform } = await import('@archon/core/workflows/headless-platform');
    const user = await findOrCreateUserByPlatformIdentity('cli', 'app-fixture');
    const conversation = await getOrCreateConversation(
      'cli',
      'app-fixture',
      f.codebaseId,
      undefined,
      user.id
    );
    const source = await prepareWorkflowSource(host.deps, { sourceRoot: f.project });
    const discovery = await discoverWorkflowsWithConfig(
      f.project,
      loadConfig,
      host.deps.providers,
      source.roots
    );
    const workflow = discovery.workflows.find(entry => entry.workflow.name === 'app')?.workflow;
    if (!workflow) throw new Error('Fixture discovery failed');
    const result = await new InProcessWorkflowEngine(host.deps).submit({
      platform: new HeadlessPlatform(),
      conversationId: conversation.id,
      origin: { conversationId: conversation.id, userId: user.id },
      cwd: f.project,
      workflow,
      userMessage: 'verify',
      options: { codebaseId: f.codebaseId, preparedSource: source },
    });
    if (!('paused' in result)) throw new Error('Fixture did not pause');
  });
  const paused = row(f);
  if (paused?.status !== 'paused') throw new Error('Fixture run did not pause');
  return paused;
}

function markers(f: Fixture): string {
  return existsSync(f.marker) ? readFileSync(f.marker, 'utf8') : '';
}
const runForeground = (f: Fixture) =>
  cli(f, host => workflowRunCommand(host, f.project, 'app', 'verify', { noWorktree: true }));

test('normal CLI execution joins bootstrap, repository resolution and bash/script/AI delivery', async () => {
  const f = await fixture();
  expect((await runForeground(f)).status).toBe(0);
  expect(markers(f)).toBe('bash\nscript\nai\n');
  expect(readFileSync(join(f.root, 'scope'), 'utf8')).toBe('scoped\n');
  expect(row(f)?.status).toBe('completed');
});

test('no App configuration preserves explicit environment over ambient credentials', async () => {
  const f = await fixture({ mode: 'absent' });
  expect((await runForeground(f)).status).toBe(0);
  expect(markers(f)).toBe('bash\nscript\nai\n');
  expect(existsSync(join(f.root, 'mint'))).toBe(false);
});

test('a detached child bootstraps App auth independently without minting in the parent', async () => {
  const f = await fixture({ ai: false });
  const args = ['workflow', 'run', 'app', 'verify', '--no-worktree', '--detach', '--json'];
  const launched = await asCli(f, args, () =>
    cli(f, host =>
      workflowRunCommand(host, f.project, 'app', 'verify', {
        noWorktree: true,
        detach: true,
        json: true,
      })
    )
  );
  expect(launched.status, launched.output).toBe(0);
  const ack = JSON.parse(launched.stdout) as { runId: string; logPath: string | null };
  detachedRuns.push({ id: ack.runId, home: f.home, pidFile: f.ownerPidFile });
  const deadline = Date.now() + 20000;
  while (row(f)?.status !== 'completed' && Date.now() < deadline) await Bun.sleep(25);
  expect(row(f)?.status).toBe('completed');
  expect(markers(f)).toBe('bash\nscript\n');
  expect(readFileSync(join(f.root, 'mint'), 'utf8')).toBe('minted\n');
  await waitForDetachedTestOwnerExit(f.ownerPidFile);
  detachedRuns.pop();
  if (ack.logPath)
    expect(readFileSync(ack.logPath, 'utf8').includes('stub-installation-')).toBe(false);
}, 30000);

test('cold CLI resume resolves credentials again from captured workflow source', async () => {
  const f = await fixture({ fail: true });
  expect((await runForeground(f)).status).not.toBe(0);
  const failed = row(f);
  if (!failed) throw new Error('Fixture run missing');
  expect(failed.status).toBe('failed');
  writeFileSync(join(f.project, 'allow'), 'ready');
  const resumed = await cli(f, host => workflowResumeCommand(host, failed.id, false, f.project));
  expect(resumed.status, resumed.output).toBe(0);
  expect(markers(f)).toBe('bash\nscript\nai\n');
  expect(readFileSync(join(f.root, 'mint'), 'utf8')).toBe('minted\nminted\n');
});

test.each(['user', 'scrub', 'fallback'] as const)(
  'CLI preserves per-user policy: %s',
  async mode => {
    const f = await fixture({ mode });
    const result = await runForeground(f);
    expect(result.status, result.output).toBe(0);
    expect(markers(f)).toBe('bash\nscript\nai\n');
  }
);

test('wait auto-resume re-resolves through the same process provider', async () => {
  const f = await fixture({ wait: 'timer' });
  expect((await runForeground(f)).status).toBe(0);
  expect(markers(f)).toBe('bash\nscript\nai\n');
  expect(readFileSync(join(f.root, 'mint'), 'utf8')).toBe('minted\nminted\n');
});

test('inline attention answer initializes App auth for the resumed script and AI nodes', async () => {
  const f = await fixture({ wait: 'attention' });
  expect((await runForeground(f)).status).toBe(0);
  const paused = row(f);
  if (!paused) throw new Error('Fixture run missing');
  expect(paused.status).toBe('paused');
  expect(markers(f)).toBe('bash\n');
  const { wait } = JSON.parse(paused.metadata) as { wait: { pauseId: string } };
  const answered = await cli(f, host =>
    workflowAnswerCommand(
      host,
      paused.id,
      wait.pauseId,
      { choose: [] },
      'ship it',
      false,
      f.project
    )
  );
  expect(answered.status, answered.output).toBe(0);
  expect(row(f)?.status).toBe('completed');
  expect(markers(f)).toBe('bash\nscript\nai\n');
  expect(readFileSync(join(f.root, 'mint'), 'utf8')).toBe('minted\nminted\n');
});

test('cold signal preflights configuration before mutation, then admits with bot credentials', async () => {
  const f = await fixture({ wait: 'event' });
  const paused = await pausedRun(f);
  const { resumeAt } = (JSON.parse(paused.metadata) as { wait: { resumeAt: string } }).wait;
  const signal = () =>
    runWorkflowContinuation(
      routeContext(f, ['workflow', 'signal', paused.id], {
        event: 'ready',
        'resume-at': resumeAt,
        json: true,
      }),
      'signal'
    );
  await cliOk(f, async () => {
    process.env.GITHUB_APP_PRIVATE_KEY = 'invalid';
    registerGitHubAppAuthProvider(null);
    await expect(signal()).rejects.toBeInstanceOf(AppPrivateKeyError);
  });
  expect(row(f)?.metadata).toBe(paused.metadata);
  const admitted = await cli(f, signal);
  expect(admitted.status, admitted.output).toBe(0);
  expect(markers(f)).toBe('bash\nscript\nai\n');
});

test('invalid configuration prevents detached dispatch before a pending run exists', async () => {
  const f = await fixture();
  await cliOk(f, async () => {
    process.env.GITHUB_APP_PRIVATE_KEY = 'invalid';
    registerGitHubAppAuthProvider(null);
    const route = routeContext(f, ['workflow', 'run', 'app', 'verify'], {
      detach: true,
      json: true,
    });
    await expect(prepareWorkflowRoute(route)).rejects.toBeInstanceOf(AppPrivateKeyError);
  });
  expect(row(f)).toBeNull();
  expect(markers(f)).toBe('');
  expect(existsSync(join(f.root, 'mint'))).toBe(false);
});

test('cold wake initializes credentials before admitting a due workflow', async () => {
  const f = await fixture({ wait: 'timer' });
  const paused = await pausedRun(f);
  const { resumeAt } = (JSON.parse(paused.metadata) as { wait: { resumeAt: string } }).wait;
  await Bun.sleep(Math.max(0, Date.parse(resumeAt) - Date.now() + 10));
  const woken = await cli(f, host => workflowContinuationCommand(host, 'wake', [], { json: true }));
  expect(woken.status, woken.output).toBe(0);
  expect(row(f)?.status).toBe('completed');
  expect(markers(f)).toBe('bash\nscript\nai\n');
});

test('default worktree CLI execution delivers repository-scoped App credentials to every node', async () => {
  const f = await fixture({ git: true });
  const result = await cli(f, host => workflowRunCommand(host, f.project, 'app', 'verify'));
  expect(result.status, result.output).toBe(0);
  expect(markers(f)).toBe('bash\nscript\nai\n');
  expect(readFileSync(join(f.root, 'scope'), 'utf8')).toBe('scoped\n');
  expect(row(f)?.status).toBe('completed');
  const db = new Database(join(f.home, 'archon.db'), { readonly: true });
  try {
    const isolation = db
      .query<{ working_path: string }, []>(
        'SELECT working_path FROM remote_agent_isolation_environments'
      )
      .get();
    expect(isolation).not.toBeNull();
    expect(isolation?.working_path).not.toBe(f.project);
  } finally {
    db.close();
  }
});

// An ambient GH_TOKEN next to App credentials is refused as a conflict before any mint.
test('App mint failure fails the run before any node runs', async () => {
  const f = await fixture({ mintFailure: true });
  const result = await runForeground(f);
  expect(result.status).not.toBe(0);
  expect(result.output.includes('Stub installation mint refused')).toBe(true);
  expect(readFileSync(join(f.root, 'scope'), 'utf8')).toBe('scoped\n');
  expect(row(f)?.status).toBe('failed');
  expect(markers(f)).toBe('');
});

test('a run token reaches its own repository unless the install config widens it', async () => {
  const f = await fixture();
  expect((await runForeground(f)).status).toBe(0);
  expect(readFileSync(join(f.root, 'mint-repositories'), 'utf8')).toBe('["fixture-repo"]');

  mkdirSync(f.home, { recursive: true });
  writeFileSync(
    join(f.home, 'config.yaml'),
    'githubApp:\n  tokenRepositories:\n    Fixture-Owner/fixture-repo: [fixture-owner/*]\n'
  );
  const { clearConfigCache } = await import('@archon/core/config/config-loader');
  // The loaded global config is process-wide; later tests use their own homes.
  clearConfigCache();
  try {
    expect((await runForeground(f)).status).toBe(0);
    expect(readFileSync(join(f.root, 'mint-repositories'), 'utf8')).toBe('null');
  } finally {
    clearConfigCache();
  }
});

test('registered App auth leaves non-GitHub codebases using their existing environment', async () => {
  const f = await fixture({ mintFailure: true, repositoryUrl: 'https://example.com/owner/repo' });
  expect((await runForeground(f)).status).toBe(0);
  expect(row(f)?.status).toBe('completed');
  expect(markers(f)).toBe('bash\nscript\nai\n');
  expect(existsSync(join(f.root, 'scope'))).toBe(false);
  expect(existsSync(join(f.root, 'mint'))).toBe(false);
});

test('trigger execution in a cold child delivers repository-scoped App credentials', async () => {
  const f = await fixture({ ai: false });
  const config = join(f.root, 'trigger.json');
  writeFileSync(
    config,
    JSON.stringify({
      version: 1,
      sourceInstanceId: 'app-fixture',
      binding: {
        bindingId: 'app-fixture',
        bindingRevision: null,
        hostId: 'app-fixture',
        runAsUserId: f.triggerUserId,
        resource: 'app-fixture',
        overlap: 'queue',
        launch: {
          cwd: f.project,
          workflowName: 'app',
          inputs: {},
          isolation: { kind: 'in-place' },
        },
      },
      schedule: { intervalSeconds: 60, runAtLoad: false },
    })
  );
  const { spawnAdmitted, triggerCommand } = await import('./trigger');
  const fired = await asCli(f, ['trigger', 'fire', '--binding', config], () =>
    cli(f, host =>
      triggerCommand(
        host,
        'fire',
        [],
        { config },
        { dispatch: (requestId, hostId) => spawnAdmitted(host, requestId, hostId) }
      )
    )
  );
  expect(fired.status, fired.output).toBe(0);
  const deadline = Date.now() + 20000;
  while (!['completed', 'failed'].includes(row(f)?.status ?? '') && Date.now() < deadline)
    await Bun.sleep(25);
  const triggered = row(f);
  if (triggered) detachedRuns.push({ id: triggered.id, home: f.home, pidFile: f.ownerPidFile });
  expect(triggered?.status).toBe('completed');
  expect(markers(f)).toBe('bash\nscript\n');
  expect(readFileSync(join(f.root, 'scope'), 'utf8')).toBe('scoped\n');
}, 30000);

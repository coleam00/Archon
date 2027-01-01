// @archon-test-isolated
/**
 * GitHub App credentials reach every node a CLI host executes, and the agent that answers
 * `archon chat`.
 *
 * GitHub is a server in this process that GITHUB_URL points at, so the real App JWT and
 * token path runs. It also serves git smart HTTP for the fixture repository through
 * `git http-backend`, so a run's push goes through Archon's helper and the CLI process's
 * credential source as it does against GitHub. Its tokens expire inside the refresh margin,
 * so every resolution mints again and a refreshed token is visible as a new one. Commands run
 * in this process, and so does the `start execute` of every start they hand off
 * (`in-process-executor`). Two cases keep a child process because the child's own App
 * bootstrap is what they prove: a cold `start execute` child, and the wake watcher.
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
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
import { registerGitHubAppAuthProvider } from '@archon/core/github-auth/process-app';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { canonicalPath } from '@archon/paths/canonical-path';
import { GIT_CREDENTIAL_PORT_ENV } from '@archon/paths/github-token-env';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  claudeDescriptor,
  clearRegistry,
  getRegisteredProviders,
  registerProvider,
} from '@archon/providers';
import type { NativeTool } from '@archon/providers/types';
import { captureCli, captureCommand, captureWorkflowCommand } from '../test-support/command';
import { route, runRoute } from '../test-support/cli-route';
import { settle } from '../test-support/in-process-executor';
import { loadWorkflowCommands } from '../routes/workflow';
import { operatorCliOperations, runOperation } from '../routes/operator-operations';
import type { CliRouteContext } from '../routes/context';
import { OPERATOR_CALLER } from '../utils/cli-caller';
import { answerGitHttp, basicLogin, loginRequired } from '../test-support/git-http-backend';
import { archonDbPath, readArchonDb } from '../test-support/archon-db';

// The loader refuses an empty GITHUB_APP_INSTALLATION_ID, and captureCommand can only set
// keys, so an inherited value is removed for this whole (isolated) test process.
delete process.env.GITHUB_APP_INSTALLATION_ID;

const CLI_ENTRY = join(import.meta.dir, '..', 'cli.ts');
const roots: string[] = [];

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
  for (const root of roots.splice(0)) await removeTempTree(root);
});

async function answerGitHub(request: Request): Promise<Response> {
  const f = current;
  const path = new URL(request.url).pathname;
  if (f && path.startsWith(`${GIT_REPOSITORY}/`)) return await answerGit(f, request);
  if (!f || !request.headers.get('authorization')?.toLowerCase().startsWith('bearer '))
    return Response.json({ message: 'Unexpected GitHub request' }, { status: 401 });
  if (
    request.method === 'GET' &&
    /^\/api\/v3\/repos\/fixture-owner\/(fixture-repo|listed)\/installation$/.test(path)
  ) {
    appendFileSync(join(f.root, 'scope'), 'scoped\n');
    return Response.json({ id: 42 });
  }
  if (request.method === 'POST' && path === '/api/v3/app/installations/42/access_tokens') {
    if (f.mintFailure)
      return Response.json({ message: 'Stub installation mint refused' }, { status: 403 });
    // `ghs_`: the gh shim refreshes only installation tokens, which it knows by that prefix.
    const token = `ghs_stub-${String(++minted)}`;
    appendFileSync(f.mintedFile, `${token}\n`);
    appendFileSync(join(f.root, 'mint'), 'minted\n');
    const body = (await request.json().catch(() => ({}))) as { repositories?: string[] };
    writeFileSync(join(f.root, 'mint-repositories'), JSON.stringify(body.repositories ?? null));
    // Expires within the refresh margin, so every resolution mints again.
    const expires = new Date(Date.now() + 1000).toISOString();
    return Response.json({ token, expires_at: expires }, { status: 201 });
  }
  return Response.json({ message: 'Unexpected GitHub request' }, { status: 404 });
}

const GIT_REPOSITORY = '/fixture-owner/fixture-repo.git';

/**
 * Whether runs get the `gh` shim. It is a POSIX script, so Windows runs keep the start
 * token for `gh` (a documented limit); git's pushes are proven on every platform.
 */
const SHIM = process.platform !== 'win32';

/** Every installation token the stub GitHub minted for the fixture, oldest first. */
function mintedTokens(f: Fixture): string[] {
  return lines(f.mintedFile);
}

function lines(file: string): string[] {
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
}

/**
 * Git smart HTTP for the fixture repository, as GitHub answers it: 401 with a Basic
 * challenge unless the request carries a token the stub minted, then `git http-backend`
 * over the bare repository, recording the token each request used.
 */
async function answerGit(f: Fixture, request: Request): Promise<Response> {
  const { user, password: token } = basicLogin(request);
  if (user !== 'x-access-token' || !token || !mintedTokens(f).includes(token))
    return loginRequired();
  appendFileSync(join(f.root, 'git-tokens'), `${token}\n`);
  return await answerGitHttp(request, {
    projectRoot: join(f.root, 'github'),
    home: f.root,
    user,
  });
}

const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs1', format: 'pem' })
  .toString();
type CredentialMode = 'bot' | 'absent' | 'user' | 'scrub' | 'fallback';
interface Fixture {
  root: string;
  project: string;
  home: string;
  env: NodeJS.ProcessEnv;
  /** One line per installation token the stub GitHub minted. */
  mintedFile: string;
  marker: string;
  mode: CredentialMode;
  deliveryMode: CredentialMode;
  mintFailure: boolean;
  /** Registered as a repository project, not as a folder project. */
  repository: boolean;
  codebaseId: string;
  triggerUserId: string;
  /** A loopback port nothing listens on, for the `dead` push. */
  deadPort: number;
  /** What the fake agent does with the env it was given, once its credentials are checked. */
  act?: (env: Record<string, string>, tools: readonly NativeTool[]) => Promise<void>;
}
interface RunRow {
  id: string;
  status: string;
  metadata: string;
}
function row(f: Fixture): RunRow | null {
  if (!existsSync(archonDbPath(f.home))) return null;
  return readArchonDb(f.home, db =>
    db
      .query<RunRow, []>(
        'SELECT id, status, metadata FROM remote_agent_workflow_runs ORDER BY started_at DESC LIMIT 1'
      )
      .get()
  );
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
        : '[ "${GH_TOKEN#ghs_stub-}" != "$GH_TOKEN" ] && [ "$GITHUB_TOKEN" = "$GH_TOKEN" ]';
}

function scriptCredentialCheck(mode: CredentialMode, mintedFile: string): string {
  return mode === 'scrub'
    ? '!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN'
    : mode === 'absent'
      ? "process.env.GH_TOKEN === 'explicit-fixture' && process.env.GITHUB_TOKEN === 'explicit-fixture'"
      : mode === 'user'
        ? "process.env.GH_TOKEN === 'stub-user-credential' && process.env.GITHUB_TOKEN === process.env.GH_TOKEN"
        : `require('node:fs').readFileSync(${JSON.stringify(mintedFile)}, 'utf8').split('\\n').includes(process.env.GH_TOKEN) && process.env.GITHUB_TOKEN === process.env.GH_TOKEN`;
}

function aiCredentialDelivered(f: Fixture, token: string | undefined): boolean {
  switch (f.deliveryMode) {
    case 'user':
      return token === 'stub-user-credential';
    case 'scrub':
      return token === '';
    case 'absent':
      return token === 'explicit-fixture';
    default:
      return mintedTokens(f).includes(token ?? '');
  }
}

/**
 * The password git gets for the fixture repository in an agent's shell, as the provider process
 * hands its env on: the host's own git credential is blank there. The operator's own helper would
 * answer if anything asked it, so a mode that must not use it shows. Undefined when git gets none.
 */
async function agentGitLogin(
  f: Fixture,
  env: Record<string, string> | undefined
): Promise<string | undefined> {
  const config = join(f.root, 'host.gitconfig');
  writeFileSync(
    config,
    '[credential]\n\thelper = "!f() { echo username=operator; echo password=operator-login; }; f"\n'
  );
  const fill = Bun.spawn(['git', 'credential', 'fill'], {
    cwd: f.root,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: config,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      ARCHON_GIT_CREDENTIAL: '',
      ...env,
    },
    stdin: new Blob([`url=${github.url.origin}${GIT_REPOSITORY}\n\n`]),
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const answer = await new Response(fill.stdout).text();
  await fill.exited;
  return /^password=(.*)$/m.exec(answer)?.[1];
}

/** Whether git in an agent's shell acts as the mode says, as `aiCredentialDelivered` does for gh. */
async function aiGitLoginDelivered(
  f: Fixture,
  env: Record<string, string> | undefined
): Promise<boolean> {
  const login = await agentGitLogin(f, env);
  switch (f.mode) {
    case 'user':
      return login === 'stub-user-credential';
    case 'scrub':
      return login === undefined;
    case 'absent':
      return login === 'operator-login';
    default:
      // A folder project reaches only what `tokenRepositories` lists for it, which is nothing here.
      return f.repository ? mintedTokens(f).includes(login ?? '') : login === undefined;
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
          // A chat's title carries no GitHub identity, and its turn is the one judged here.
          if (options?.purpose === 'title-generation') {
            yield { type: 'result', text: 'titled', sessionId: 'title-session' };
            yield { type: 'settled' };
            return;
          }
          if (
            !aiCredentialDelivered(f, options?.env?.GH_TOKEN) ||
            options?.env?.GITHUB_TOKEN !== options?.env?.GH_TOKEN
          )
            throw new Error('AI credential delivery failed');
          if (!(await aiGitLoginDelivered(f, options?.env)))
            throw new Error('AI git login delivery failed');
          if (
            f.deliveryMode !== 'absent' &&
            !['GH_TOKEN', 'GITHUB_TOKEN'].every(key => options?.protectedEnvKeys?.includes(key))
          )
            throw new Error('Injected credentials unprotected');
          await f.act?.(options?.env ?? {}, options?.nativeTools ?? []);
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
  expect(result.output.includes('ghs_stub-')).toBe(false);
  expect(result.output.includes('stub-user-credential')).toBe(false);
  return result;
}

/**
 * Run an `archon` command line through the CLI's own routes, as a fresh process does: no host
 * is prebuilt and no credential source is inherited, so the route decides whether this
 * process executes runs and serves their credentials.
 */
async function cliRoute(f: Fixture, argv: string[]): ReturnType<typeof captureCli> {
  const result = await captureCli([...argv, '--cwd', f.project], coldEnv(f));
  registerGitHubAppAuthProvider(null);
  expect(result.output.includes('ghs_stub-')).toBe(false);
  return result;
}

/** `cli` for a step that must succeed; an `expect` failing inside it fails the test. */
async function cliOk(f: Fixture, command: (host: WorkflowHost) => Promise<unknown>) {
  const result = await cli(f, command);
  expect(result.status, result.output).toBe(0);
  return result;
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
    inheritedEnv: process.env,
    forgeTrustedEnv: process.env,
    caller: OPERATOR_CALLER,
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
  /**
   * Add a `push` node after the pause, so it runs in the segment the start path executes:
   * `live` pushes to the stub GitHub twice and calls `gh` once (a repository project, whose
   * reach includes the fixture repository); `dead` does the same against a credential
   * source port nothing listens on, with an operator askpass and global helper that would
   * answer if anything asked them.
   */
  push?: 'live' | 'dead';
  /**
   * Make the project a managed clone of the stub GitHub's repository: its origin is the
   * fixture repository over HTTP, with Archon's helper registered as repository setup does.
   */
  githubOrigin?: boolean;
}

const WAIT_BODY: Record<NonNullable<FixtureOptions['wait']>, string> = {
  attention: '      attention: Decide\n      form: message',
  event: '      event: ready\n      deadline_ms: 60000',
  timer: '      duration_ms: 1000',
};

/** The `push` node's script; see {@link FixtureOptions.push}. */
function pushScript(f: Fixture, push: NonNullable<FixtureOptions['push']>): string {
  const url = `${github.url.origin}${GIT_REPOSITORY}`;
  const work = join(f.root, 'push-work');
  const commit = `git -C '${work}' -c user.name=Fixture -c user.email=fixture@example.test commit -q --allow-empty`;
  // The stub gh goes right after the gh shim's directory on the run's PATH, ahead of any gh
  // installed on this machine.
  const gh = `PATH="$(printf %s "$PATH" | sed 's|/gh-shim:|/gh-shim:${join(f.root, 'bin')}:|')" gh api user`;
  const ghSteps = (step: string): string[] => (SHIM ? [step] : []);
  const steps = [
    "printf '%s\\n' \"$GH_TOKEN\" > '" + join(f.root, 'run-token') + "'",
    `git init -q '${work}'`,
    `${commit} -m first`,
  ];
  if (push === 'live')
    return [
      ...steps,
      `git -C '${work}' push -q '${url}' HEAD:refs/heads/first`,
      `${commit} -m second`,
      `git -C '${work}' push -q '${url}' HEAD:refs/heads/second`,
      ...ghSteps(gh),
    ].join('\n');
  return [
    ...steps,
    `export ${GIT_CREDENTIAL_PORT_ENV}=${String(f.deadPort)}`,
    // The operator's askpass and global helper, as git would find them in their shell.
    `export GIT_ASKPASS='${join(f.root, 'askpass')}' GIT_CONFIG_GLOBAL='${join(f.root, 'operator.gitconfig')}'`,
    `if git -C '${work}' push -q '${url}' HEAD:refs/heads/first 2> '${join(f.root, 'push-error')}'; then exit 51; fi`,
    ...ghSteps(`if ${gh} 2> '${join(f.root, 'gh-error')}'; then exit 52; fi`),
  ].join('\n');
}

/** The fixture workflow: every node checks the credential it was delivered. */
function appWorkflow(f: Fixture, options: FixtureOptions): string {
  const check = bashCredentialCheck(f.deliveryMode);
  const scriptCheck = scriptCredentialCheck(f.deliveryMode, f.mintedFile);
  const pause = options.wait
    ? `  - id: pause\n    depends_on: [bash]\n    wait:\n${WAIT_BODY[options.wait]}\n`
    : '';
  const refuse = options.fail
    ? '  - id: refuse\n    depends_on: [bash]\n    bash: test -f allow\n'
    : '';
  let scriptAfter = 'bash';
  if (options.wait) scriptAfter = 'pause';
  else if (options.fail) scriptAfter = 'refuse';
  let push = '';
  if (options.push) {
    const script = pushScript(f, options.push).replaceAll('\n', '\n      ');
    push = `  - id: push\n    depends_on: [${scriptAfter}]\n    bash: |\n      ${script}\n`;
    scriptAfter = 'push';
  }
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
${refuse}${pause}${push}  - id: script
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
  const repository =
    options.git === true || options.push === 'live' || options.githubOrigin === true;
  if (repository) initGit(project);
  const mode = options.mode ?? 'bot';
  const closed = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const deadPort = closed.port ?? 0;
  await closed.stop(true);
  const f: Fixture = {
    root,
    project,
    home: join(root, 'home'),
    env: fixtureEnvironment(mode),
    mintedFile: join(root, 'minted'),
    marker: join(root, 'marker'),
    mode,
    deliveryMode: options.mintFailure ? 'absent' : mode,
    mintFailure: options.mintFailure === true,
    repository,
    codebaseId: '',
    triggerUserId: '',
    deadPort,
  };
  current = f;
  writeFileSync(join(project, '.archon/workflows/app.yaml'), appWorkflow(f, options));
  writeFileSync(
    join(project, '.archon/config.yaml'),
    'assistant: claude\nenv:\n  GH_TOKEN: explicit-fixture\n  GITHUB_TOKEN: explicit-fixture\n' +
      (repository ? 'worktree:\n  path: .worktrees\n  baseBranch: main\n' : '')
  );
  if (repository) publishGit(root, project);
  const githubRepository = join(root, 'github', GIT_REPOSITORY);
  if (options.push || options.githubOrigin)
    git(['init', '--bare', '-q', '-b', 'main', githubRepository]);
  if (options.githubOrigin) {
    git(['push', '-q', githubRepository, 'main'], project);
    git(['remote', 'set-url', 'origin', `${github.url.origin}${GIT_REPOSITORY}`], project);
  }
  if (options.push) {
    // A script, never a copied system binary: records the token gh was run with.
    mkdirSync(join(root, 'bin'));
    writeFileSync(
      join(root, 'bin', 'gh'),
      `#!/bin/sh\nprintf '%s\\n' "$GH_TOKEN" >> '${join(root, 'gh-tokens')}'\n`,
      { mode: 0o755 }
    );
    // What the operator's own credentials would answer with, if anything asked them.
    writeFileSync(
      join(root, 'askpass'),
      `#!/bin/sh\ntouch '${join(root, 'askpass-asked')}'\necho operator-secret\n`,
      {
        mode: 0o755,
      }
    );
    writeFileSync(
      join(root, 'operator.gitconfig'),
      // A double-quoted git-config value treats `\` as an escape, so a Windows path goes in
      // with forward slashes, which git's sh also accepts.
      `[credential]\n\thelper = "!f() { touch '${join(root, 'helper-asked').replaceAll('\\', '/')}'; echo username=operator; echo password=operator-secret; }; f"\n`
    );
  }
  await cliOk(f, async () => {
    const { createCodebase } = await import('@archon/core/db/codebases');
    const users = await import('@archon/core/db/users');
    const codebase = await createCodebase({
      name: 'fixture',
      default_cwd: project,
      kind: repository ? 'repo' : 'folder',
      // On the host GITHUB_URL names: only its repositories get the App's token.
      repository_url:
        options.repositoryUrl ?? `${github.url.origin}/fixture-owner/fixture-repo.git`,
    });
    f.codebaseId = codebase.id;
    if (options.githubOrigin) {
      const { installCredentialHelper } = await import(
        '@archon/core/github-auth/credential-helper-install'
      );
      const installed = await installCredentialHelper(project);
      if (installed.kind === 'failed') throw installed.error;
    }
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
    const discovery = await discoverWorkflowsWithConfig(f.project, loadConfig, source.roots);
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

/**
 * The `live` push node pushed twice and called `gh` once (where the shim runs) as the App,
 * each with a token the source minted for that call: distinct minted tokens, counting the
 * run's own.
 */
function expectPushedAsApp(f: Fixture): void {
  const used = [
    ...lines(join(f.root, 'run-token')),
    ...new Set(lines(join(f.root, 'git-tokens'))),
    ...lines(join(f.root, 'gh-tokens')),
  ];
  expect(used).toHaveLength(1 + PUSH_MINTS);
  expect(new Set(used).size).toBe(1 + PUSH_MINTS);
  for (const token of used) expect(mintedTokens(f)).toContain(token);
  const bare = join(f.root, 'github', GIT_REPOSITORY);
  for (const branch of ['first', 'second'])
    git(['--git-dir', bare, 'rev-parse', '-q', '--verify', `refs/heads/${branch}`]);
}

/** The `live` push node's mints: two pushes, and a gh call where the shim runs. */
const PUSH_MINTS = SHIM ? 3 : 2;

function markers(f: Fixture): string {
  return existsSync(f.marker) ? readFileSync(f.marker, 'utf8') : '';
}

/** The env of a cold CLI process for the fixture: it inherits no credential source. */
function coldEnv(f: Fixture): NodeJS.ProcessEnv {
  return {
    ...f.env,
    ARCHON_HOME: f.home,
    [GIT_CREDENTIAL_PORT_ENV]: '',
    ARCHON_GIT_CREDENTIAL: '',
  };
}

/**
 * Register the host's providers, with the fake claude. The routes keep the registry they find
 * (see beforeAll).
 */
async function registerFakeClaude(f: Fixture): Promise<void> {
  await captureCommand(coldEnv(f), async () => {
    const { registerHostProviders } = await import(
      '@archon/core/providers/register-host-providers'
    );
    clearRegistry();
    await registerHostProviders();
    useFakeClaude(f);
  });
}

function titled(f: Fixture): boolean {
  return readArchonDb(
    f.home,
    db =>
      db.query('SELECT 1 FROM remote_agent_conversations WHERE title IS NOT NULL').get() !== null
  );
}

/** `archon chat --project <fixture>` through its CLI route, answered by the fake claude. */
async function runChat(
  f: Fixture,
  site: { cwd: string; project: string[] } = {
    cwd: f.project,
    project: ['--project', f.codebaseId],
  }
): Promise<{ status: number; output: string }> {
  await registerFakeClaude(f);
  const { act } = f;
  f.act = async (env, tools) => {
    await act?.(env, tools);
    // The title is written in the background; it must not reopen the database after the command.
    while (!titled(f)) await Bun.sleep(10);
  };
  try {
    const chat = await runRoute(coldEnv(f), site.cwd, route.chat, [
      ...['chat', ...site.project, 'push the branch'],
    ]);
    const output = chat.stdout + chat.stderr;
    expect(output.includes('ghs_stub-')).toBe(false);
    expect(output.includes('stub-user-credential')).toBe(false);
    return { status: chat.exitCode, output };
  } finally {
    clearRegistry();
    registerGitHubAppAuthProvider(null);
  }
}

/** The status the credential source gives `credential` for a repository of fixture-owner. */
async function askSource(port: string, credential: string, repo: string): Promise<number> {
  const { protocol, host } = github.url;
  const answer = await fetch(`http://127.0.0.1:${port}/git-credential`, {
    method: 'POST',
    body: JSON.stringify({
      protocol: protocol.replace(':', ''),
      host,
      path: `fixture-owner/${repo}`,
      credential,
    }),
  });
  await answer.body?.cancel();
  return answer.status;
}

/**
 * `workflow run --workflow app --project <fixture> --no-follow <flags>` (by default in place,
 * `--no-worktree`), then the `trigger
 * execute` of the start it handed off, each through its CLI route in this process as a cold
 * process runs it: the executor's route decides whether it serves App credentials. Its status
 * is the executor's.
 */
async function runForeground(
  f: Fixture,
  flags: string[] = ['--no-worktree']
): Promise<{ status: number; output: string }> {
  const env = coldEnv(f);
  await registerFakeClaude(f);
  try {
    const started = await runRoute(env, f.project, route.run, [
      ...['workflow', 'run', '--workflow', 'app', '--project', f.codebaseId],
      ...['--message', 'verify', '--no-follow', ...flags],
    ]);
    expect(started.exitCode, started.stderr).toBe(0);
    const ran = await settle(env, f.project);
    expect(ran).toHaveLength(1);
    const [executed] = ran;
    if (!executed) throw new Error('No start was handed off');
    const output = executed.stdout + executed.stderr;
    expect(output.includes('ghs_stub-')).toBe(false);
    expect(output.includes('stub-user-credential')).toBe(false);
    return { status: executed.exitCode, output };
  } finally {
    clearRegistry();
    registerGitHubAppAuthProvider(null);
  }
}

test('normal CLI execution joins bootstrap, repository resolution and bash/script/AI delivery', async () => {
  const f = await fixture({ push: 'live' });
  expect((await runForeground(f)).status).toBe(0);
  expect(markers(f)).toBe('bash\nscript\nai\n');
  expectPushedAsApp(f);
  expect(readFileSync(join(f.root, 'scope'), 'utf8')).toBe('scoped\n');
  expect(row(f)?.status).toBe('completed');
});

test('no App configuration preserves explicit environment over ambient credentials', async () => {
  const f = await fixture({ mode: 'absent' });
  expect((await runForeground(f)).status).toBe(0);
  expect(markers(f)).toBe('bash\nscript\nai\n');
  expect(existsSync(join(f.root, 'mint'))).toBe(false);
});

test('cold CLI resume resolves credentials again from captured workflow source', async () => {
  const f = await fixture({ fail: true, push: 'live', ai: false });
  expect((await runForeground(f)).status).not.toBe(0);
  const failed = row(f);
  if (!failed) throw new Error('Fixture run missing');
  expect(failed.status).toBe('failed');
  writeFileSync(join(f.project, 'allow'), 'ready');
  const resumed = await cliRoute(f, ['workflow', 'run', '--internal-resume-run', failed.id]);
  expect(resumed.status, resumed.output).toBe(0);
  expect(markers(f)).toBe('bash\nscript\n');
  expectPushedAsApp(f);
  expect(mintedTokens(f)).toHaveLength(2 + PUSH_MINTS);
});

test.each(['user', 'scrub', 'fallback'] as const)(
  'CLI preserves per-user policy: %s',
  async mode => {
    const f = await fixture({ mode, git: true });
    const result = await runForeground(f);
    expect(result.status, result.output).toBe(0);
    expect(markers(f)).toBe('bash\nscript\nai\n');
  }
);

test('an attention answer by ref, then resume, initializes App auth for the resumed nodes', async () => {
  const f = await fixture({ wait: 'attention', push: 'live', ai: false });
  expect((await runForeground(f)).status).toBe(0);
  const paused = row(f);
  if (!paused) throw new Error('Fixture run missing');
  expect(paused.status).toBe('paused');
  expect(markers(f)).toBe('bash\n');
  const { wait } = JSON.parse(paused.metadata) as { wait: { pauseId: string } };
  const answered = await cliRoute(f, [
    'workflow',
    'answer',
    '--ref',
    `${paused.id}:${wait.pauseId}`,
    '--text',
    'ship it',
  ]);
  expect(answered.status, answered.output).toBe(0);
  const resumed = await cliRoute(f, ['workflow', 'run', '--internal-resume-run', paused.id]);
  expect(resumed.status, resumed.output).toBe(0);
  expect(row(f)?.status).toBe('completed');
  expect(markers(f)).toBe('bash\nscript\n');
  expectPushedAsApp(f);
  expect(mintedTokens(f)).toHaveLength(2 + PUSH_MINTS);
});

test('a dead credential source fails the push and gh with their reasons, never the operator', async () => {
  const f = await fixture({ push: 'dead' });
  const result = await runForeground(f);
  expect(result.status, result.output).toBe(0);
  expect(readFileSync(join(f.root, 'push-error'), 'utf8')).toContain('git-credential-archon:');
  if (SHIM) expect(readFileSync(join(f.root, 'gh-error'), 'utf8')).toContain('gh (archon shim):');
  expect(existsSync(join(f.root, 'gh-tokens'))).toBe(false);
  expect(existsSync(join(f.root, 'git-tokens'))).toBe(false);
  expect(existsSync(join(f.root, 'askpass-asked'))).toBe(false);
  expect(existsSync(join(f.root, 'helper-asked'))).toBe(false);
});

test('cold signal preflights configuration before mutation, then admits with bot credentials', async () => {
  const f = await fixture({ wait: 'event', push: 'live' });
  const paused = await pausedRun(f);
  const { pauseId } = (JSON.parse(paused.metadata) as { wait: { pauseId: string } }).wait;
  const signal = async () =>
    runOperation(
      await loadWorkflowCommands(
        routeContext(f, ['workflow', 'signal'], { ref: `${paused.id}:${pauseId}`, json: true })
      ),
      operatorCliOperations,
      'waitSignal'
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
  expectPushedAsApp(f);
});

test('the wake watcher serves the credentials of the run it resumes from its own process', async () => {
  const f = await fixture({ wait: 'timer', push: 'live', ai: false });
  const paused = await pausedRun(f);
  const { resumeAt } = (JSON.parse(paused.metadata) as { wait: { resumeAt: string } }).wait;
  await Bun.sleep(Math.max(0, Date.parse(resumeAt) - Date.now() + 10));
  // The real `wake --watch` entry, as the installed wake job starts it.
  const watcher = Bun.spawn(
    [process.execPath, CLI_ENTRY, 'workflow', 'wake', '--watch', '--json'],
    {
      cwd: f.project,
      env: {
        ...process.env,
        ...f.env,
        ARCHON_HOME: f.home,
        DATABASE_URL: '',
        ARCHON_TELEMETRY_DISABLED: '1',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    }
  );
  const output = Promise.all([
    new Response(watcher.stdout).text(),
    new Response(watcher.stderr).text(),
  ]).then(texts => texts.join(''));
  try {
    const deadline = Date.now() + 20000;
    while (row(f)?.status !== 'completed' && Date.now() < deadline) await Bun.sleep(25);
  } finally {
    watcher.kill('SIGTERM');
    await watcher.exited;
  }
  const printed = await output;
  expect(row(f)?.status, printed).toBe('completed');
  expect(markers(f)).toBe('bash\nscript\n');
  expectPushedAsApp(f);
  expect(printed.includes('ghs_stub-')).toBe(false);
}, 30000);

test('default worktree CLI execution delivers repository-scoped App credentials to every node', async () => {
  const f = await fixture({ githubOrigin: true });
  const result = await runForeground(f, []);
  expect(result.status, result.output).toBe(0);
  // The worktree's base was fetched from the managed clone's GitHub origin before the run
  // started, through Archon's helper with this process's engine credential.
  const fetched = lines(join(f.root, 'git-tokens'));
  expect(fetched.length).toBeGreaterThan(0);
  for (const token of fetched) expect(mintedTokens(f)).toContain(token);
  expect(markers(f)).toBe('bash\nscript\nai\n');
  expect(readFileSync(join(f.root, 'scope'), 'utf8')).toBe('scoped\n');
  expect(row(f)?.status).toBe('completed');
  const isolation = readArchonDb(f.home, db =>
    db
      .query<{ working_path: string }, []>(
        'SELECT working_path FROM remote_agent_isolation_environments'
      )
      .get()
  );
  expect(isolation).not.toBeNull();
  expect(isolation?.working_path).not.toBe(f.project);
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
  const f = await fixture({ ai: false, push: 'live' });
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
  const { triggerCommand } = await import('./trigger');
  let executor = '';
  const fired = await cli(f, host =>
    triggerCommand(
      host,
      'fire',
      [],
      { config },
      {
        // The cold `start execute` child is the subject, so it is spawned as a process of
        // its own: nothing of this process's App bootstrap reaches it.
        dispatch: async (requestId, hostId) => {
          const child = Bun.spawn(
            [process.execPath, CLI_ENTRY, 'start', 'execute', requestId, '--host', hostId],
            {
              cwd: f.project,
              env: { ...process.env, DATABASE_URL: '', ARCHON_TELEMETRY_DISABLED: '1' },
              stdout: 'pipe',
              stderr: 'pipe',
            }
          );
          executor = (
            await Promise.all([
              new Response(child.stdout).text(),
              new Response(child.stderr).text(),
            ])
          ).join('');
          expect(await child.exited, executor).toBe(0);
          return null;
        },
      }
    )
  );
  expect(fired.status, fired.output).toBe(0);
  expect(executor.includes('ghs_stub-')).toBe(false);
  expect(row(f)?.status).toBe('completed');
  expect(markers(f)).toBe('bash\nscript\n');
  expect(readFileSync(join(f.root, 'scope'), 'utf8')).toBe('scoped\n');
  expectPushedAsApp(f);
}, 30000);

test("a chat turn pushes as the App within its project's reach, and only while it lasts", async () => {
  const f = await fixture({ push: 'live' });
  writeFileSync(
    join(f.home, 'config.yaml'),
    'githubApp:\n  tokenRepositories:\n    fixture-owner/fixture-repo: [fixture-owner/listed]\n'
  );
  let credential = '';
  let port = '';
  f.act = async env => {
    credential = env.ARCHON_GIT_CREDENTIAL ?? '';
    port = process.env[GIT_CREDENTIAL_PORT_ENV] ?? '';
    const push = Bun.spawn(['bash', '-c', pushScript(f, 'live')], {
      env: { ...process.env, ...env },
      stdout: 'ignore',
      stderr: 'pipe',
    });
    const errors = await new Response(push.stderr).text();
    expect(await push.exited, errors).toBe(0);
    expect(await askSource(port, credential, 'fixture-repo')).toBe(200);
    expect(await askSource(port, credential, 'listed')).toBe(200);
    expect(await askSource(port, credential, 'outside')).toBe(403);
  };
  const { clearConfigCache } = await import('@archon/core/config/config-loader');
  try {
    const chat = await runChat(f);
    expect(chat.status, chat.output).toBe(0);
  } finally {
    clearConfigCache();
  }
  expectPushedAsApp(f);
  // The source still listens, in this process. Asked as the fixture's install, so the project is
  // found as it was during the turn, and only the turn's end refuses.
  const after = await captureCommand(coldEnv(f), async () => {
    expect(await askSource(port, credential, 'fixture-repo')).toBe(403);
  });
  expect(after.status, after.output).toBe(0);
  expect(after.output).toContain('turn_ended');
});

// The same fake agent judges a run's AI node in each mode, so both are held to one expectation.
test.each(['user', 'scrub', 'fallback', 'absent'] as const)(
  'a chat turn gets the GitHub access a run gets: %s',
  async mode => {
    const f = await fixture({ mode, git: true });
    const chat = await runChat(f);
    expect(chat.status, chat.output).toBe(0);
    expect(markers(f)).toBe('ai\n');
  }
);

test('a chat without a project has no git login, and adds a private repository by its address', async () => {
  const f = await fixture({ githubOrigin: true, repositoryUrl: 'https://example.com/owner/repo' });
  writeFileSync(join(f.home, 'config.yaml'), 'defaultAssistant: claude\n');
  // A clone that is not given the App's token must fail here, never ask the operator's keychain.
  Object.assign(f.env, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(f.root, 'clone.gitconfig'),
    GIT_ASKPASS: 'false',
  });
  // The App is on, but without a project the agent is judged as a person who has not connected.
  f.mode = f.deliveryMode = 'scrub';
  let reply = '';
  f.act = async (_env, tools) => {
    const add = tools.find(tool => tool.name === 'projectAdd');
    reply = (await add?.handler({ url: `${github.url.origin}${GIT_REPOSITORY}` })) ?? '';
  };
  const chat = await runChat(f, { cwd: f.root, project: [] });
  expect(chat.status, chat.output).toBe(0);
  const added = JSON.parse(reply) as { ok: boolean; project?: { path: string } };
  expect(added.ok, reply).toBe(true);
  expect(existsSync(join(added.project?.path ?? '', '.archon/workflows/app.yaml'))).toBe(true);
});

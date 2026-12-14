// @archon-test-isolated
/**
 * GitHub App credentials reach every node a CLI host executes.
 *
 * GitHub is a server in this process that GITHUB_URL points at, so the real App JWT and
 * Octokit path runs. It also serves git smart HTTP for the fixture repository through
 * `git http-backend`, so a run's push goes through Archon's helper and the CLI process's
 * credential source as it does against GitHub. Its tokens expire inside the refresh margin,
 * so every resolution mints again and a refreshed token is visible as a new one. Commands run in this process. Two cases keep a child process because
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
import { GIT_CREDENTIAL_PORT_ENV } from '@archon/paths/github-token-env';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  claudeDescriptor,
  clearRegistry,
  getRegisteredProviders,
  registerProvider,
} from '@archon/providers';
import { captureCli, captureWorkflowCommand } from '../test-support/command';
import {
  stopDetachedTestOwner,
  waitForDetachedTestOwnerExit,
} from '../test-support/detached-owner';
import { DETACHED_RUN_OWNER_ENV } from '../utils/detached-run-control';
import { prepareWorkflowRoute } from '../routes/workflow';
import { operatorCliOperations, runOperation } from '../routes/operator-operations';
import type { CliRouteContext } from '../routes/context';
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
  if (f && path.startsWith(`${GIT_REPOSITORY}/`)) return await answerGit(f, request, path);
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
async function answerGit(f: Fixture, request: Request, path: string): Promise<Response> {
  const basic = /^basic (.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  const [user, token] = basic ? atob(basic).split(':') : [];
  if (user !== 'x-access-token' || !token || !mintedTokens(f).includes(token))
    return new Response('Unauthorized', {
      status: 401,
      headers: { 'WWW-Authenticate': 'Basic realm="fixture"' },
    });
  appendFileSync(join(f.root, 'git-tokens'), `${token}\n`);
  const body = new Uint8Array(await request.arrayBuffer());
  const backend = Bun.spawn(['git', 'http-backend'], {
    env: {
      PATH: process.env.PATH,
      HOME: f.root,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_PROJECT_ROOT: join(f.root, 'github'),
      GIT_HTTP_EXPORT_ALL: '1',
      // http-backend enables receive-pack only for an authenticated user.
      REMOTE_USER: user,
      PATH_INFO: path,
      QUERY_STRING: new URL(request.url).search.slice(1),
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers.get('content-type') ?? '',
      CONTENT_LENGTH: String(body.length),
      HTTP_CONTENT_ENCODING: request.headers.get('content-encoding') ?? '',
    },
    stdin: body,
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const output = Buffer.from(await new Response(backend.stdout).arrayBuffer());
  await backend.exited;
  const split = output.indexOf('\r\n\r\n');
  const headers = new Headers();
  let status = 200;
  for (const line of output.subarray(0, split).toString('latin1').split('\r\n')) {
    const colon = line.indexOf(':');
    const [name, value] = [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
    if (name.toLowerCase() === 'status') status = Number.parseInt(value, 10);
    else headers.append(name, value);
  }
  return new Response(output.subarray(split + 4), { status, headers });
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
  /** One line per installation token the stub GitHub minted. */
  mintedFile: string;
  marker: string;
  mode: CredentialMode;
  deliveryMode: CredentialMode;
  mintFailure: boolean;
  codebaseId: string;
  triggerUserId: string;
  /** A loopback port nothing listens on, for the `dead` push. */
  deadPort: number;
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
          if (
            !aiCredentialDelivered(f, options?.env?.GH_TOKEN) ||
            options?.env?.GITHUB_TOKEN !== options?.env?.GH_TOKEN
          )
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
  const result = await captureCli([...argv, '--cwd', f.project], {
    ...f.env,
    ARCHON_HOME: f.home,
    [GIT_CREDENTIAL_PORT_ENV]: '',
    ARCHON_GIT_CREDENTIAL: '',
  });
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
  wait?: 'event' | 'timer' | 'attention' | 'approval';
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
  approval: '',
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
  let pause = '';
  if (options.wait === 'approval')
    pause = '  - id: pause\n    depends_on: [bash]\n    approval: { message: Go on? }\n';
  else if (options.wait)
    pause = `  - id: pause\n    depends_on: [bash]\n    wait:\n${WAIT_BODY[options.wait]}\n`;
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
    entry: join(root, 'entry.ts'),
    env: fixtureEnvironment(mode),
    ownerPidFile: join(root, 'owner.pid'),
    mintedFile: join(root, 'minted'),
    marker: join(root, 'marker'),
    mode,
    deliveryMode: options.mintFailure ? 'absent' : mode,
    mintFailure: options.mintFailure === true,
    codebaseId: '',
    triggerUserId: '',
    deadPort,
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
const runForeground = (f: Fixture) =>
  cli(f, host => workflowRunCommand(host, f.project, 'app', 'verify', { noWorktree: true }));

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

test('a detached child bootstraps App auth independently without minting in the parent', async () => {
  const f = await fixture({ ai: false, push: 'live' });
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
  // The child's own source served the push and gh; the parent minted nothing.
  expectPushedAsApp(f);
  expect(mintedTokens(f)).toHaveLength(1 + PUSH_MINTS);
  await waitForDetachedTestOwnerExit(f.ownerPidFile);
  detachedRuns.pop();
  if (ack.logPath) expect(readFileSync(ack.logPath, 'utf8').includes('ghs_stub-')).toBe(false);
}, 30000);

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

test('an approval answered by ref, then resumed, gets a source serving its push and gh', async () => {
  const f = await fixture({ wait: 'approval', push: 'live', ai: false });
  expect((await runForeground(f)).status).toBe(0);
  const paused = row(f);
  expect(paused?.status).toBe('paused');
  if (!paused) throw new Error('Fixture run missing');
  const { approval } = JSON.parse(paused.metadata) as { approval: { pauseId: string } };
  const ref = `${paused.id}:${approval.pauseId}`;
  const approved = await cliRoute(f, ['workflow', 'answer', '--ref', ref, '--choose', 'approve']);
  expect(approved.status, approved.output).toBe(0);
  const resumed = await cliRoute(f, ['workflow', 'run', '--internal-resume-run', paused.id]);
  expect(resumed.status, resumed.output).toBe(0);
  expect(row(f)?.status).toBe('completed');
  expect(markers(f)).toBe('bash\nscript\n');
  expectPushedAsApp(f);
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
      await prepareWorkflowRoute(
        routeContext(f, ['workflow', 'signal'], { ref: `${paused.id}:${pauseId}`, json: true })
      ),
      operatorCliOperations,
      'wait-signal'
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
  const result = await cli(f, host => workflowRunCommand(host, f.project, 'app', 'verify'));
  expect(result.status, result.output).toBe(0);
  // The worktree's base was fetched from the managed clone's GitHub origin before the run
  // started, through Archon's helper with this process's engine credential.
  const fetched = lines(join(f.root, 'git-tokens'));
  expect(fetched.length).toBeGreaterThan(0);
  for (const token of fetched) expect(mintedTokens(f)).toContain(token);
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
  expectPushedAsApp(f);
}, 30000);

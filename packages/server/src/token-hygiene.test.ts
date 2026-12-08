/**
 * Token hygiene: no GitHub token path prints a token.
 *
 * Each case drives one path's real code with a distinctive token, as GH_TOKEN, as
 * GITHUB_TOKEN or as an App installation token, on a success, refusal or failure branch.
 * It captures every log line (after the logger's redaction), every `console` and stream
 * write, and the text the path returns or throws, and fails naming the path when the token
 * is in any of them, whole or as URL userinfo. Two groups of cases live elsewhere on the same
 * harness from `@archon/paths/test-utils`: the CLI's paths in the CLI package's
 * `token-hygiene.test.ts` (the server does not depend on the CLI), and server boot through
 * `startServer` in `index.boot.test.ts`, whose `mock.module` stubs for the rest of startup
 * would replace the real modules every case here runs.
 *
 * A new token source registers with the redactor (`registerSecret`) and gets a case here.
 * It gets no token-absence assertion of its own.
 *
 * What counts as output: a value a path must hand on is not output. The env a subprocess
 * receives, the credential git is given, the token the git-credential endpoint answers with
 * and an Octokit client's `auth` are the path's job; this file checks only what the path
 * prints, logs, returns as a failure, or throws.
 *
 * Failure fixtures echo the token back the way git, `gh`, plugins and GitHub can: the fake
 * GitHub's git endpoint answers a failing clone with a protocol error that names the
 * password it was sent, and its API answers 401 with the Authorization header in the body.
 * A failure branch only passes when the path keeps that echo out of its output.
 *
 * Tokens are never registered for masking here: production registers at mint or
 * selection, and pre-registering would hide a missing registration.
 *
 * Everything runs against loopback fixtures: a fake GitHub Enterprise host (`GITHUB_URL`)
 * on 127.0.0.1 serving git and the REST API, and `gh` and forge plugin scripts on a temp
 * PATH. No `mock.module`, so this file shares a process with nothing it could pollute.
 */
import { afterAll, beforeAll, describe, spyOn, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { Fetch } from '@archon/adapters/forge/github/api';
import { rootLogger } from '@archon/paths';
import {
  assertTokenAbsent,
  type CapturedOutput,
  captureOutput,
  errorText,
  type GitHubTokenForm,
  githubTokenSentinel,
  removeTempTree,
} from '@archon/paths/test-utils';

// Loggers take their level when created, and most are created on first use, so every
// debug and trace line of the paths below is captured.
rootLogger.level = 'trace';

const { startPlatformAdapters } = await import('./platform-adapters');
const { createProjectForgeReader, projectCredentialEnv } = await import('./services/project-forge');
const { registerGitCredentialRoute } = await import('./git-credential-route');
const { ensureRepoReady } = await import('@archon/adapters/forge/github/repository-readiness');
const { GitHubAdapter } = await import('@archon/adapters');
const { handleGithubOperation } = await import('@archon/adapters/forge/github/operations');
const { ConversationLockManager, createGitHubAppAuthProvider, getLinkedIssueNumbers } =
  await import('@archon/core');
const { registerGitHubAppAuthProvider } = await import('@archon/core/workflows/store-adapter');
const clone = await import('@archon/core/handlers/clone');
const { installCredentialHelper, installCredentialHelperScript } = await import(
  '@archon/core/github-auth/credential-helper-install'
);
const git = await import('@archon/git');
const { dispatchForge } = await import('@archon/forge/dispatch');
const { discoverPlugins } = await import('@archon/forge/discovery');
const { resolveWorkflowGithubEnvironment } = await import('@archon/workflows/run-credential-env');
const { hashGitCredentialSecret, newGitCredential, formatGitCredential } = await import(
  '@archon/workflows/run-git-credential-binding'
);
const { OpenAPIHono } = await import('@hono/zod-openapi');

// --- Fixtures ---------------------------------------------------------------------------

let root: string;
/** Directory of the `gh` stub, prepended to PATH by cases that run `gh`. */
let binDir: string;
/** The forge plugin script and the files it and the `gh` stub read their behaviour from. */
let pluginCommand: string;
let fixtureDir: string;
let privateKey: string;
let server: ReturnType<typeof Bun.serve>;
let webUrl: string;
let ghe: string;
let barePath: string;

/** What the fake GitHub answers; each case sets what it needs. */
const fake = {
  /** The token the App installation-token endpoint mints. */
  appToken: '',
  /** `refuse` answers the installation-token request with GitHub's 403. */
  mint: 'ok' as 'ok' | 'refuse',
  git: 'ok' as 'ok' | 'deny' | 'echo',
  api: 'ok' as 'ok' | 'refuse',
  /**
   * What `/internal/git-credential` answers the installed credential helper: the token, a
   * 500 whose body names it, or a 200 that names it without the `token` field.
   */
  credential: 'ok' as 'ok' | 'fail' | 'shapeless',
};

const pkt = (line: string): string => (line.length + 4).toString(16).padStart(4, '0') + line;

/** The password of a Basic or the token of a Bearer/token Authorization header. */
function presented(request: Request): string {
  const header = request.headers.get('authorization') ?? '';
  if (header.startsWith('Basic ')) {
    return Buffer.from(header.slice(6), 'base64').toString().split(':').slice(1).join(':');
  }
  return header.replace(/^(?:token|bearer) /i, '');
}

function fakeGitHub(request: Request): Response | Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === '/internal/git-credential') {
    if (fake.credential === 'ok') return Response.json({ token: fake.appToken });
    if (fake.credential === 'fail')
      return new Response(`no token: ${fake.appToken} expired`, { status: 500 });
    return Response.json({ tok: fake.appToken });
  }
  if (path.startsWith('/api/v3/')) {
    const api = path.slice('/api/v3'.length);
    if (/^\/repos\/[^/]+\/[^/]+\/installation$/.test(api)) return Response.json({ id: 1 });
    if (api === '/app/installations/1/access_tokens') {
      if (fake.mint === 'refuse') {
        return Response.json(
          { message: 'Resource not accessible by integration' },
          { status: 403 }
        );
      }
      const expires = new Date(Date.now() + 3_600_000).toISOString();
      return Response.json({ token: fake.appToken, expires_at: expires }, { status: 201 });
    }
    // GitHub's own refusal. The token still reaches the failure: Octokit's error carries the
    // request, Authorization header included, unless Octokit masks it. A 403, not a 401:
    // Octokit's App auth retries a 401 on a new token for seconds (replication delay).
    if (fake.api === 'refuse') {
      return Response.json({ message: 'Resource not accessible by integration' }, { status: 403 });
    }
    if (api.endsWith('/comments')) return Response.json({ id: 1, html_url: `${webUrl}/c/1` });
    return Response.json({});
  }
  // Git over HTTP: the first request carries no credential and is challenged.
  if (!request.headers.get('authorization')) {
    return new Response('auth', {
      status: 401,
      headers: { 'WWW-Authenticate': 'Basic realm="fake-github"' },
    });
  }
  if (fake.git === 'deny') return new Response('denied', { status: 403 });
  if (fake.git === 'echo') {
    // A smart-HTTP protocol error, which git prints as `fatal: remote error: ...`.
    return new Response(
      `${pkt('# service=git-upload-pack\n')}0000${pkt(`ERR credential ${presented(request)} rejected\n`)}`,
      { headers: { 'Content-Type': 'application/x-git-upload-pack-advertisement' } }
    );
  }
  // Dumb HTTP from the bare fixture; `/<owner>/<repo>.git/...` all serve the same repo.
  const rest = path.replace(/^\/[^/]+\/[^/]+\.git\//, '');
  const file = Bun.file(join(barePath, rest));
  return file
    .exists()
    .then(found => (found ? new Response(file) : new Response('not found', { status: 404 })));
}

/** A GitHub forge plugin claiming github.com and the fake Enterprise host. */
const pluginScript = (dir: string, enterprise: string): string => `
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const dir = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
if (args[0] === 'metadata') {
  console.log(JSON.stringify({
    protocol: 1, name: 'github', version: '1', forge: 'github',
    hosts: ['github.com', ${JSON.stringify(enterprise)}],
    capabilities: ['resolve', 'pr.view', 'repo.overview'],
    token_env: ['GH_TOKEN', 'GITHUB_TOKEN'],
  }));
  process.exit(0);
}
const request = await Bun.stdin.json();
if (request.op === 'resolve') {
  const url = new URL(request.remote);
  const repo = { host: url.host, path: url.pathname.replace(/^\\/|\\.git$/g, '') };
  const value = { kind: 'resolved', forge: 'github', repo, plugin: { name: 'github', version: '1' } };
  console.log(JSON.stringify({ operationId: request.operationId, ok: true, result: { op: 'resolve', value } }));
  process.exit(0);
}
if (readFileSync(join(dir, 'plugin-mode'), 'utf8') === 'fail') {
  console.error('plugin: GitHub refused ' + process.env.ARCHON_FORGE_TOKEN);
  process.exit(7);
}
const repo = request.repo ?? request.selector?.repo;
const value = request.op === 'repo.overview'
  ? {
      repo, since: request.since, url: 'https://' + repo.host + '/' + repo.path,
      name: repo.path, description: null, stars: 0,
      stats: {
        issues_open: { count: 0, url: 'https://x/i' },
        prs_open: { count: 0, url: 'https://x/p' },
        prs_draft: { count: 0, url: 'https://x/d' },
      },
      pull_requests: [], issues: [],
    }
  : null;
console.log(JSON.stringify({ operationId: request.operationId, ok: true, result: { op: request.op, value } }));
`;

/** `gh auth token` prints the token file; `gh api graphql` answers or echoes GH_TOKEN. */
const ghScript = (dir: string): string => `#!/bin/sh
dir='${dir}'
mode=$(cat "$dir/gh-mode")
if [ "$1" = auth ]; then
  if [ "$mode" = fail ]; then echo "gh: token $(cat "$dir/gh-token") is invalid" >&2; exit 4; fi
  cat "$dir/gh-token"; exit 0
fi
if [ "$mode" = fail ]; then echo "HTTP 401: Bad credentials (token $GH_TOKEN$GITHUB_TOKEN$GH_ENTERPRISE_TOKEN)" >&2; exit 1; fi
echo 7
`;

async function run(args: string[], cwd?: string): Promise<void> {
  const child = Bun.spawn(['git', ...args], { cwd, stdout: 'ignore', stderr: 'pipe' });
  if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
}

const BASE_ENV = { ...process.env };

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'token-hygiene-'));
  fixtureDir = join(root, 'fixture');
  binDir = join(root, 'bin');
  mkdirSync(fixtureDir);
  mkdirSync(binDir);
  writeFileSync(join(binDir, 'gh'), ghScript(fixtureDir));
  chmodSync(join(binDir, 'gh'), 0o755);
  pluginCommand = join(binDir, 'archon-forge-github');
  writeFileSync(
    pluginCommand,
    `#!/bin/sh\nexec "${process.execPath}" "${join(root, 'plugin.ts')}" "$@"\n`
  );
  chmodSync(pluginCommand, 0o755);
  privateKey = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey;

  // A one-commit bare repository served over dumb HTTP.
  const work = join(root, 'work');
  barePath = join(root, 'served.git');
  await run(['init', '-q', '-b', 'main', work]);
  writeFileSync(join(work, 'README.md'), 'fixture\n');
  await run(['add', '.'], work);
  await run(
    ['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'init'],
    work
  );
  await run(['clone', '-q', '--bare', work, barePath]);
  await run(['update-server-info'], barePath);

  server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: fakeGitHub });
  webUrl = `http://127.0.0.1:${String(server.port)}`;
  ghe = `127.0.0.1:${String(server.port)}`;
  writeFileSync(join(root, 'plugin.ts'), pluginScript(fixtureDir, ghe));
});

afterAll(async () => {
  server.stop(true);
  await removeTempTree(root);
});

function restoreEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in BASE_ENV)) delete process.env[key];
  }
  Object.assign(process.env, BASE_ENV);
}

const TOKEN_ENV_KEYS = Object.keys(process.env).filter(key =>
  /^(GH_|GITHUB_|ARCHON_|WEBHOOK_SECRET$|TOKEN_ENCRYPTION_KEY$)/.test(key)
);

/**
 * The env every case starts from: the fake GitHub as the GitHub host, a scratch Archon home
 * and git config, and no GitHub credential or Archon setting inherited from the machine.
 */
function caseEnv(home: string): void {
  restoreEnv();
  for (const key of TOKEN_ENV_KEYS) delete process.env[key];
  const gitConfig = join(home, 'gitconfig');
  writeFileSync(gitConfig, '');
  Object.assign(process.env, {
    ARCHON_HOME: home,
    GITHUB_URL: webUrl,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    PATH: `${binDir}${delimiter}${dirname(process.execPath)}${delimiter}${BASE_ENV.PATH ?? ''}`,
  });
}

/** App mode as the server reads it: credentials for the fake GitHub, and a webhook secret. */
function appEnv(): void {
  Object.assign(process.env, {
    GITHUB_APP_ID: '12345',
    GITHUB_APP_PRIVATE_KEY: privateKey,
    WEBHOOK_SECRET: 'hygiene-webhook-secret',
  });
}

/** The token as its form arrives: in the env for a PAT, from the fake mint for an App. */
function supply(form: GitHubTokenForm, token: string): void {
  if (form === 'GH_TOKEN' || form === 'GITHUB_TOKEN') process.env[form] = token;
  else fake.appToken = token;
}

function appProvider() {
  return createGitHubAppAuthProvider(
    {
      appId: '12345',
      privateKey,
      slug: 'archon-hygiene',
      defaultInstallationId: undefined,
      apiBaseUrl: `${webUrl}/api/v3`,
    },
    async () => []
  );
}

/** A check about the branch itself; its message never carries a captured value. */
function must(condition: boolean, what: string): void {
  if (!condition) throw new Error(`expected ${what}`);
}

/** The error `promise` rejects with, recorded as output; fails when it resolves. */
async function rejection(captured: CapturedOutput, promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    captured.record(errorText(error));
    return error;
  }
  throw new Error('expected the path to fail');
}

interface Branch {
  forms: readonly GitHubTokenForm[];
  /**
   * Drive the path; record whatever it returns or throws that a caller could print.
   * `another` gives a further token of a form, checked for absence like `token`, for a
   * branch that holds two at once.
   */
  run(
    token: string,
    form: GitHubTokenForm,
    captured: CapturedOutput,
    another: (form: GitHubTokenForm) => string
  ): Promise<void>;
}

interface TokenPath {
  name: string;
  branches: Record<string, Branch>;
}

const PAT_FORMS = ['GH_TOKEN', 'GITHUB_TOKEN'] as const;
const ALL_FORMS = ['GH_TOKEN', 'GITHUB_TOKEN', 'app'] as const;

/**
 * A codebase store with nothing registered that records the one `/clone` creates. It holds
 * only what `/clone` reads on its way through a clone; the rest of the store is never called.
 */
function cloneStore(): Parameters<typeof clone.cloneRepository>[0] {
  const store: Pick<
    Parameters<typeof clone.cloneRepository>[0],
    | 'listCodebaseClaims'
    | 'findCodebaseByDefaultCwd'
    | 'createCodebase'
    | 'getCodebaseCommands'
    | 'updateCodebaseCommands'
  > = {
    listCodebaseClaims: async () => [],
    findCodebaseByDefaultCwd: async () => null,
    createCodebase: async input => ({
      id: 'hygiene-codebase',
      kind: 'repo',
      name: input.name,
      repository_url: input.repository_url ?? null,
      default_cwd: input.default_cwd,
      default_branch: input.default_branch ?? null,
      ai_assistant_type: 'claude',
      commands: {},
      created_at: new Date(),
      updated_at: new Date(),
    }),
    getCodebaseCommands: async () => ({}),
    updateCodebaseCommands: async () => undefined,
  };
  return store as Parameters<typeof clone.cloneRepository>[0];
}

function adapter(form: GitHubTokenForm, token: string) {
  return new GitHubAdapter(
    form === 'app' ? { kind: 'app', provider: appProvider() } : { kind: 'pat', token },
    'hygiene-webhook-secret',
    new ConversationLockManager(),
    'archon',
    { retryDelayMs: () => 0 }
  );
}

function platformContext() {
  return {
    lockManager: new ConversationLockManager(),
    botName: 'archon',
    registry: { workflowPlatforms: new Map(), activePlatforms: [] },
    installedChatIds: new Set<string>(),
  };
}

/** Plugin discovery and dispatch for the fixture plugin, as the server's forge access has. */
function forgeOptions() {
  const env = {
    PATH: process.env.PATH,
    HOME: fixtureDir,
    GH_CONFIG_DIR: fixtureDir,
  };
  const config = {
    plugins: [{ plugin: 'github', command: pluginCommand }],
    hosts: { [ghe]: 'github' },
    scanPath: false,
  };
  return { env, config };
}

function prView(host: string) {
  return {
    operationId: 'hygiene-read',
    op: 'pr.view' as const,
    selector: {
      kind: 'head' as const,
      repo: { host, path: 'acme/widget' },
      headRepo: { host, path: 'acme/widget' },
      head: 'feature',
    },
  };
}

/** The App dependency a run's credential resolution takes, minting from the fake host. */
function appInstallations(provider = appProvider()) {
  return {
    resolveInstallationToken: (owner: string, repo: string) =>
      provider.getInstallationToken(owner, repo),
    installCliShim: () => binDir,
  };
}

/**
 * Run `installCredentialHelper` on `repoPath` with git's `failAt`-th config write failing the
 * way git does, repeating the command line with the credential URL in it.
 */
async function failingRewrite(
  failAt: number,
  repoPath: string,
  captured: CapturedOutput
): Promise<void> {
  const exec = git.execFileAsync;
  let writes = 0;
  const spy = spyOn(git, 'execFileAsync').mockImplementation(async (file, args, options) => {
    if ((args.includes('--replace-all') || args.includes('--add')) && ++writes === failAt) {
      throw Object.assign(new Error(`Command failed: git ${args.join(' ')}`), {
        code: 128,
        cmd: args.join(' '),
        stderr: args.join(' '),
      });
    }
    return exec(file, args, options);
  });
  try {
    const result = await installCredentialHelper(repoPath);
    must(result.kind === 'failed', 'a failed rewrite');
    captured.record(JSON.stringify(result));
    if (result.kind === 'failed') captured.record(errorText(result.error));
  } finally {
    spy.mockRestore();
  }
}

function setMode(name: 'plugin-mode' | 'gh-mode', mode: 'ok' | 'fail'): void {
  writeFileSync(join(fixtureDir, name), mode);
}

const PATHS: TokenPath[] = [
  {
    name: 'token selection',
    branches: Object.fromEntries(
      ['github.com', 'ghe'].flatMap(hostName => [
        [
          `env token selected on ${hostName}`,
          {
            forms: PAT_FORMS,
            run: async (token, form, captured) => {
              setMode('plugin-mode', 'ok');
              const host = hostName === 'ghe' ? ghe : 'github.com';
              const result = await dispatchForge(prView(host), {
                ...forgeOptions(),
                credentialEnv: { [form]: token },
              });
              captured.record(JSON.stringify(result));
              must(
                result.credentialSource === form,
                `the ${form} credential to be selected ${JSON.stringify(result).replaceAll(token, '<S>')}`
              );
            },
          },
        ],
        [
          `plugin rejects and echoes the selected token on ${hostName}`,
          {
            forms: PAT_FORMS,
            run: async (token, form, captured) => {
              setMode('plugin-mode', 'fail');
              const host = hostName === 'ghe' ? ghe : 'github.com';
              const result = await dispatchForge(prView(host), {
                ...forgeOptions(),
                credentialEnv: { [form]: token },
              });
              captured.record(JSON.stringify(result));
              must(!result.response.ok, 'the read to fail');
            },
          },
        ],
        [
          `gh auth token success on ${hostName}`,
          {
            forms: ['GH_TOKEN'],
            run: async (token, _form, captured) => {
              setMode('plugin-mode', 'ok');
              setMode('gh-mode', 'ok');
              writeFileSync(join(fixtureDir, 'gh-token'), token);
              const host = hostName === 'ghe' ? ghe : 'github.com';
              const result = await dispatchForge(prView(host), {
                ...forgeOptions(),
                credentialEnv: {},
              });
              captured.record(JSON.stringify(result));
              must(result.credentialSource === 'gh auth token', 'the gh login to be selected');
            },
          },
        ],
        [
          `gh auth token failure on ${hostName}`,
          {
            forms: ['GH_TOKEN'],
            run: async (token, _form, captured) => {
              setMode('gh-mode', 'fail');
              writeFileSync(join(fixtureDir, 'gh-token'), token);
              const host = hostName === 'ghe' ? ghe : 'github.com';
              const result = await dispatchForge(prView(host), {
                ...forgeOptions(),
                credentialEnv: {},
              });
              captured.record(JSON.stringify(result));
              must(!result.response.ok, 'the read to fail');
            },
          },
        ],
      ])
    ),
  },
  {
    name: 'GitHub adapter startup',
    branches: {
      'starts in its mode': {
        forms: ALL_FORMS,
        run: async (token, form) => {
          if (form === 'app') appEnv();
          else process.env.WEBHOOK_SECRET = 'hygiene-webhook-secret';
          supply(form, token);
          const adapters = await startPlatformAdapters(platformContext());
          must(adapters.github?.getAuthMode() === (form === 'app' ? 'app' : 'pat'), 'its mode');
        },
      },
    },
  },
  {
    name: 'webhook clone',
    branches: Object.fromEntries(
      (['ok', 'deny', 'echo'] as const).map(mode => [
        { ok: 'clones', deny: 'denied clone', echo: 'failed clone echoes the token' }[mode],
        {
          forms: ALL_FORMS,
          run: async (token: string, form: GitHubTokenForm, captured: CapturedOutput) => {
            supply(form, token);
            fake.git = mode;
            const target = join(process.env.ARCHON_HOME ?? '', 'checkout', 'acme', 'widget');
            const ready = ensureRepoReady(
              webUrl,
              form === 'app' ? { kind: 'app', provider: appProvider() } : { kind: 'pat' },
              'acme',
              'widget',
              'main',
              { name: 'acme/widget', default_cwd: target },
              false
            );
            if (mode === 'ok') await ready;
            else {
              const error = await rejection(captured, ready);
              if (mode === 'deny')
                must(errorText(error).includes('Authentication failed'), 'a denied clone');
            }
          },
        },
      ])
    ),
  },
  {
    name: 'clone and remote reads',
    branches: {
      ...Object.fromEntries(
        (['ok', 'deny', 'echo'] as const).map(mode => [
          `/clone ${{ ok: 'clones', deny: 'denied', echo: 'failure echoes the token' }[mode]}`,
          {
            forms: ALL_FORMS,
            run: async (token: string, form: GitHubTokenForm, captured: CapturedOutput) => {
              supply(form, token);
              fake.git = mode;
              const cloned = clone.cloneRepository(
                cloneStore(),
                `${webUrl}/acme/widget.git`,
                form === 'app' ? { githubAppAuth: appProvider() } : {}
              );
              if (mode === 'ok') captured.record(JSON.stringify(await cloned));
              else await rejection(captured, cloned);
            },
          },
        ])
      ),
      ...Object.fromEntries(
        (['ok', 'deny', 'echo'] as const).map(mode => [
          `remote default branch ${{ ok: 'read', deny: 'denied', echo: 'failure echoes the token' }[mode]}`,
          {
            forms: ALL_FORMS,
            run: async (token: string, form: GitHubTokenForm, captured: CapturedOutput) => {
              supply(form, token);
              fake.git = mode;
              const inspection = await clone.inspectProjectBaseBranch(
                { url: `${webUrl}/acme/widget.git` },
                form === 'app' ? { githubAppAuth: appProvider() } : {}
              );
              captured.record(JSON.stringify(inspection));
              must(
                mode === 'ok'
                  ? inspection.kind === 'repo' && inspection.defaultBranch === 'main'
                  : inspection.kind === 'repo' && inspection.reason === 'remote_unavailable',
                `the read to be ${mode === 'ok' ? 'answered' : 'unavailable'}`
              );
            },
          },
        ])
      ),
    },
  },
  {
    name: 'forge API',
    branches: {
      'comment delivered': {
        forms: ALL_FORMS,
        run: async (token, form) => {
          supply(form, token);
          fake.api = 'ok';
          await adapter(form, token).sendMessage('acme/widget#1', 'hello');
        },
      },
      'comment refused': {
        forms: ALL_FORMS,
        run: async (token, form, captured) => {
          supply(form, token);
          fake.api = 'refuse';
          await rejection(captured, adapter(form, token).sendMessage('acme/widget#1', 'hello'));
        },
      },
      'plugin operation refused with 401 echoing the Authorization header': {
        forms: ALL_FORMS,
        run: async (token, _form, captured) => {
          const fetchImpl: Fetch = async (_input, init) =>
            Response.json(
              { message: `Bad credentials: ${new Headers(init?.headers).get('authorization')}` },
              { status: 401 }
            );
          const response = await handleGithubOperation(prView('github.com'), {
            token,
            fetch: fetchImpl,
          });
          captured.record(JSON.stringify(response));
          must(!response.ok, 'the operation to fail');
        },
      },
      'plugin operation fails with a network error naming the token': {
        forms: ALL_FORMS,
        run: async (token, _form, captured) => {
          const fetchImpl: Fetch = async () => {
            throw new Error(`connect failed for https://x-access-token:${token}@api.github.com`);
          };
          const response = await handleGithubOperation(prView('github.com'), {
            token,
            fetch: fetchImpl,
          });
          captured.record(JSON.stringify(response));
          must(!response.ok, 'the operation to fail');
        },
      },
      'GraphQL linked issues read': {
        forms: PAT_FORMS,
        run: async (token, form, captured) => {
          process.env[form] = token;
          setMode('gh-mode', 'ok');
          const issues = await getLinkedIssueNumbers('acme', 'widget', 1, ghe);
          captured.record(JSON.stringify(issues));
          must(issues.length === 1, 'the linked issue');
        },
      },
      'GraphQL failure echoes the token': {
        forms: PAT_FORMS,
        run: async (token, form, captured) => {
          process.env[form] = token;
          setMode('gh-mode', 'fail');
          for (const host of ['github.com', ghe]) {
            captured.record(JSON.stringify(await getLinkedIssueNumbers('acme', 'widget', 1, host)));
          }
        },
      },
    },
  },
  {
    name: 'project forge service',
    branches: Object.fromEntries(
      (['ok', 'fail'] as const).map(mode => [
        mode === 'ok' ? 'overview read' : 'plugin failure prints the token',
        {
          forms: ALL_FORMS,
          run: async (token: string, form: GitHubTokenForm, captured: CapturedOutput) => {
            supply(form, token);
            setMode('plugin-mode', mode);
            const { env, config } = forgeOptions();
            const githubApp =
              form === 'app'
                ? {
                    resolveInstallationToken: (owner: string, repo: string) =>
                      appProvider().getInstallationToken(owner, repo),
                    installCliShim: () => binDir,
                  }
                : undefined;
            const read = createProjectForgeReader({
              discover: () => discoverPlugins({ config, env }),
              dispatch: (request, options) => dispatchForge(request, { ...options, env }),
              credentialEnv: projectCredentialEnv(() => ({
                githubApp,
                store: { getCodebase: async () => null },
              })),
              now: () => new Date('2026-12-01T00:00:00Z'),
            });
            const forge = await read(
              { id: 'p', kind: 'repo', repository_url: `${webUrl}/acme/widget.git` },
              undefined
            );
            captured.record(JSON.stringify(forge));
            must(
              forge.kind === 'forge',
              `a forge answer ${JSON.stringify(forge).replaceAll(token, '<S>')}`
            );
          },
        },
      ])
    ),
  },
  {
    name: 'App token mint and git credential helper',
    branches: {
      'installation token minted': {
        forms: ['app'],
        run: async (token, _form, captured) => {
          fake.appToken = token;
          must((await appProvider().getInstallationToken('acme', 'widget')) === token, 'a mint');
          captured.record('minted');
        },
      },
      'mint refused after an earlier token': {
        forms: ['app'],
        run: async (token, _form, captured) => {
          fake.appToken = token;
          const provider = appProvider();
          must((await provider.getInstallationToken('acme', 'widget')) === token, 'a mint');
          fake.mint = 'refuse';
          await rejection(captured, provider.getInstallationToken('acme', 'other'));
        },
      },
      'git-credential endpoint answers and refuses': {
        forms: ['app'],
        run: async (token, _form, captured) => {
          fake.appToken = token;
          const provider = appProvider();
          const engine = newGitCredential('engine');
          const app = new OpenAPIHono();
          const host = git.resolveGitHubHost();
          registerGitCredentialRoute(
            app,
            {
              github: {
                getGitHubHost: () => host,
                getProjectToken: (project, requested) =>
                  provider.getProjectToken(project, requested),
              },
              readRun: async () => null,
            },
            hashGitCredentialSecret(engine.secret)
          );
          const ask = (credential: string) =>
            app.request('/internal/git-credential', {
              method: 'POST',
              body: JSON.stringify({
                protocol: 'http',
                host: ghe,
                path: 'acme/widget.git',
                credential,
              }),
            });
          // The answer is the token, handed to git: the expected output, not a leak.
          const answered = await ask(formatGitCredential(engine));
          must(answered.status === 200, 'an answer');
          const refused = await ask(formatGitCredential(newGitCredential('engine')));
          must(refused.status === 403, 'a refusal');
          captured.record(await refused.text());
        },
      },
      'credential helper strips a token from the remote': {
        forms: ['GH_TOKEN', 'app'],
        run: async token => {
          const repoPath = join(process.env.ARCHON_HOME ?? '', 'helper-repo');
          await run(['init', '-q', repoPath]);
          await run(
            ['remote', 'add', 'origin', `http://x-access-token:${token}@${ghe}/acme/widget.git`],
            repoPath
          );
          must((await installCredentialHelper(repoPath)).kind === 'installed', 'an install');
        },
      },
      ...Object.fromEntries(
        (['remote.origin.url', 'remote.origin.pushurl'] as const).flatMap(key =>
          [1, 2].map(failAt => [
            `credential helper rewrite ${String(failAt)} of ${key} fails`,
            {
              forms: ['GH_TOKEN', 'app'] as const,
              run: async (
                token: string,
                _form: GitHubTokenForm,
                captured: CapturedOutput,
                another: (form: GitHubTokenForm) => string
              ) => {
                const repoPath = join(process.env.ARCHON_HOME ?? '', 'helper-repo');
                await run(['init', '-q', repoPath]);
                const urls = [
                  'https://user:other-forge-secret@gitlab.com/acme/mirror.git',
                  `http://x-access-token:${token}@${ghe}/acme/one.git`,
                  `http://x-access-token:${another('GITHUB_TOKEN')}@${ghe}/acme/two.git`,
                ];
                for (const url of urls) {
                  await run(['config', '--local', '--add', key, url], repoPath);
                }
                await failingRewrite(failAt, repoPath, captured);
              },
            },
          ])
        )
      ),
      ...Object.fromEntries(
        (['ok', 'fail', 'shapeless'] as const).map(mode => [
          `installed git-credential-archon helper ${{ ok: 'answers', fail: 'server error names the token', shapeless: 'answer without a token field' }[mode]}`,
          {
            forms: ['app'] as const,
            run: async (token: string, _form: GitHubTokenForm, captured: CapturedOutput) => {
              fake.appToken = token;
              fake.credential = mode;
              const helper = Bun.spawn(['sh', installCredentialHelperScript(), 'get'], {
                stdin: new TextEncoder().encode(
                  `protocol=http\nhost=${ghe}\npath=acme/widget.git\n\n`
                ),
                stdout: 'pipe',
                stderr: 'pipe',
                env: {
                  PATH: process.env.PATH,
                  ARCHON_PORT: String(server.port),
                  ARCHON_GIT_CREDENTIAL: formatGitCredential(newGitCredential('engine')),
                },
              });
              const [stdout, stderr] = await Promise.all([
                new Response(helper.stdout).text(),
                new Response(helper.stderr).text(),
                helper.exited,
              ]);
              captured.record(stderr);
              // Git's credential reply hands the token to git and is not output; anything else
              // the helper prints on stdout is.
              const reply = `username=x-access-token\npassword=${token}\n`;
              if (mode === 'ok') must(stdout.startsWith(reply), 'the credential reply for git');
              captured.record(mode === 'ok' ? stdout.slice(reply.length) : stdout);
            },
          },
        ])
      ),
    },
  },
  {
    name: 'run credential injection',
    branches: {
      'bot token injected': {
        forms: ['app'],
        run: async (token, _form, captured) => {
          fake.appToken = token;
          const provider = appProvider();
          const environment = await resolveWorkflowGithubEnvironment(
            {
              githubApp: appInstallations(provider),
              store: { getCodebase: async () => null },
            },
            { repository_url: `${webUrl}/acme/widget.git` },
            undefined,
            { envVars: {} }
          );
          must(environment.envVars?.GH_TOKEN === token, 'the bot token in the run env');
          captured.record(JSON.stringify(environment.protectedEnvKeys));
        },
      },
      'user token injected over the bot token': {
        forms: ['user'],
        run: async (token, _form, captured, another) => {
          const bot = another('app');
          fake.appToken = bot;
          const environment = await resolveWorkflowGithubEnvironment(
            {
              githubApp: appInstallations(),
              isPerUserGitHubEnabled: () => true,
              getUserGithubToken: async () => token,
              store: { getCodebase: async () => null },
            },
            { repository_url: `${webUrl}/acme/widget.git` },
            'user-1',
            { envVars: {} }
          );
          must(environment.envVars?.GH_TOKEN === token, 'the user token over the bot token');
          captured.record(JSON.stringify(environment.protectedEnvKeys));
        },
      },
      'bot token mint refused beside a user token': {
        forms: ['user'],
        run: async (token, _form, captured) => {
          fake.mint = 'refuse';
          await rejection(
            captured,
            resolveWorkflowGithubEnvironment(
              {
                githubApp: appInstallations(),
                isPerUserGitHubEnabled: () => true,
                getUserGithubToken: async () => token,
                store: { getCodebase: async () => null },
              },
              { repository_url: `${webUrl}/acme/widget.git` },
              'user-1',
              { envVars: {} }
            )
          );
        },
      },
      'user token lookup fails and scrubs the bot token': {
        forms: ['app'],
        run: async (token, _form, captured) => {
          fake.appToken = token;
          const provider = appProvider();
          const environment = await resolveWorkflowGithubEnvironment(
            {
              githubApp: appInstallations(provider),
              isPerUserGitHubEnabled: () => true,
              getUserGithubToken: async () => {
                throw new Error('token store unavailable');
              },
              store: { getCodebase: async () => null },
            },
            { repository_url: `${webUrl}/acme/widget.git` },
            'user-1',
            { envVars: {} }
          );
          must(environment.envVars?.GH_TOKEN === '', 'the scrub');
          captured.record(JSON.stringify(environment.protectedEnvKeys));
        },
      },
    },
  },
];

const CASES = PATHS.flatMap(path =>
  Object.entries(path.branches).flatMap(([branch, { forms, run }]) =>
    forms.map(form => ({ where: `${path.name} [${form}, ${branch}]`, form, run }))
  )
);

describe('no GitHub token path prints a token', () => {
  test.each(CASES)('$where', async ({ where, form, run }) => {
    const home = mkdtempSync(join(root, 'home-'));
    caseEnv(home);
    Object.assign(fake, { appToken: '', mint: 'ok', git: 'ok', api: 'ok', credential: 'ok' });
    registerGitHubAppAuthProvider(null);
    const token = githubTokenSentinel(form, where);
    const others: string[] = [];
    const another = (other: GitHubTokenForm): string => {
      const value = githubTokenSentinel(other, `${where} ${String(others.length)}`);
      others.push(value);
      return value;
    };
    const captured = captureOutput();
    let failure: unknown;
    try {
      await run(token, form, captured, another);
    } catch (error) {
      captured.record(errorText(error));
      failure = error;
    } finally {
      captured.restore();
      registerGitHubAppAuthProvider(null);
      restoreEnv();
    }
    for (const value of [token, ...others]) assertTokenAbsent(captured, value, where);
    // The token is not in the failure: the check above would have thrown first.
    if (failure) throw failure;
  });
});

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
 * and the header a GitHub call carries are the path's job; this file checks only what the path
 * prints, logs, returns as a failure, or throws.
 *
 * Failure fixtures echo the token back the way git, `gh`, curl and plugins can: the `git`
 * stub fails a clone or remote read with a protocol error naming the password git was given,
 * and the `gh`, `curl` and plugin stubs print the token they hold. A failure branch only
 * passes when the path keeps that echo out of its output.
 *
 * Tokens are never registered for masking here: production registers at mint or
 * selection, and pre-registering would hide a missing registration.
 *
 * Nothing touches a network or a socket. `GITHUB_URL` names a GitHub Enterprise host that
 * exists only in the fixtures: a `fetch` stub answers its REST API, and scripts on a temp PATH
 * stand in for `git` (for that host only; every other git call runs the real git), `gh`,
 * `curl` and the forge plugin. No `mock.module`, so this file shares a process with nothing
 * it could pollute.
 */
import { unusedOperatorDeps } from '@archon/core/test/operator-deps';
import { afterAll, beforeAll, describe, spyOn, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { Fetch } from '@archon/core/github-auth/github-client';
import type { PlatformAdapterContext } from './platform-adapters';
import { getProjectSourcePath, rootLogger } from '@archon/paths';
import {
  GIT_CREDENTIAL_ENV_KEY,
  GIT_CREDENTIAL_PORT_ENV,
  GITHUB_APP_REPO_ENV,
  GITHUB_APP_URL_ENV,
} from '@archon/paths/github-token-env';
import {
  assertTokenAbsent,
  type CapturedOutput,
  captureOutput,
  errorText,
  type GitHubTokenForm,
  githubTokenSentinel,
  removeTempTree,
} from '@archon/paths/test-utils';

// Every debug and trace line of the paths below is captured.
rootLogger.level = 'trace';

const { startPlatformAdapters } = await import('./platform-adapters');
const { createProjectForgeReader } = await import('./services/project-forge');
const { projectCredentialEnv } = await import('@archon/core/services/project-forge-access');
const { createGitCredentialHandler } = await import(
  '@archon/core/github-auth/git-credential-source'
);
const { githubAppForgeCredential } = await import('@archon/core/github-auth/forge-credential');
const { ensureRepoReady } = await import('@archon/adapters/forge/github/repository-readiness');
const { GitHubAdapter } = await import('@archon/adapters');
const { handleGithubOperation } = await import('@archon/adapters/forge/github/operations');
const { ConversationLockManager, createGitHubAppAuthProvider, initializeWorkflowGitHubAppAuth } =
  await import('@archon/core');
const { registerGitHubAppAuthProvider } = await import('@archon/core/github-auth/process-app');
const clone = await import('@archon/core/handlers/clone');
const codebaseDb = await import('@archon/core/db/codebases');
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

// --- Fixtures ---------------------------------------------------------------------------

let root: string;
/** Directory of the `gh` stub, prepended to PATH by cases that run `gh`. */
let binDir: string;
/** The forge plugin script and the files it and the `gh` stub read their behaviour from. */
let pluginCommand: string;
let fixtureDir: string;
let privateKey: string;
let fetchStub: { mockRestore(): void };
/** The GitHub Enterprise host the fixtures stand in for. */
const ghe = 'github.hygiene.test';
const webUrl = `http://${ghe}`;

/** What the fake GitHub answers; each case sets what it needs. */
const fake = {
  /** The token the App installation-token endpoint mints. */
  appToken: '',
  /** `refuse` answers the installation-token request with GitHub's 403. */
  mint: 'ok' as 'ok' | 'refuse',
  api: 'ok' as 'ok' | 'refuse',
};

/** The fake host's REST API, as the `fetch` stub answers it. */
function fakeGitHub(request: Request): Response {
  const url = new URL(request.url);
  const path = url.pathname;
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
    // GitHub's own refusal. A 403, not a 401: App auth retries a 401 on a new token for
    // seconds, until it has spread.
    if (fake.api === 'refuse') {
      return Response.json({ message: 'Resource not accessible by integration' }, { status: 403 });
    }
    if (api.endsWith('/comments')) return Response.json({ id: 1, html_url: `${webUrl}/c/1` });
    return Response.json({});
  }
  return Response.json({ message: 'Not Found' }, { status: 404 });
}

/**
 * `git` for the fixture host. A clone or `ls-remote` of a fixture-host URL first asks real
 * `git credential fill`, with the `-c` configuration Archon passed, for the credential git
 * would send. When it is not the token the case supplied (the `git-expected` file), the stub
 * marks `git-credential-mismatch`, which fails the case, and refuses without printing either
 * value. Otherwise it answers as the git-mode file says: denied with git's 403 message, a
 * protocol error echoing the password it resolved, or, in `ok` mode, the clone or read run
 * against the bare fixture repository, a clone keeping the fixture-host URL as its origin.
 * Every other call is the real git.
 */
const gitScript = (realGit: string, dir: string): string => `#!/bin/bash
real='${realGit}'
dir='${dir}'
url=''
op=''
config=()
args=("$@")
for ((i = 0; i < ${'$'}{#args[@]}; i++)); do
  a="${'$'}{args[i]}"
  case "$a" in
    -c) config+=(-c "${'$'}{args[i + 1]}"); i=$((i + 1)) ;;
    clone|ls-remote) [ -z "$op" ] && op="$a" ;;
    '${webUrl}'/*) url="$a" ;;
  esac
done
[ -n "$url" ] && [ -n "$op" ] || exec "$real" "$@"
password=$(printf 'url=%s\n\n' "$url" |
  GIT_TERMINAL_PROMPT=0 "$real" "${'$'}{config[@]}" credential fill 2>/dev/null |
  sed -n 's/^password=//p')
if [ -z "$password" ] || [ "$password" != "$(cat "$dir/git-expected" 2>/dev/null)" ]; then
  touch "$dir/git-credential-mismatch"
  echo "fatal: Authentication failed for '$url/'" >&2
  exit 128
fi
case "$(cat "$dir/git-mode")" in
  deny) echo "fatal: unable to access '$url/': The requested URL returned error: 403" >&2; exit 128 ;;
  echo) echo "fatal: remote error: credential $password rejected" >&2; exit 128 ;;
esac
target=''
for a in "$@"; do
  shift
  if [ "$a" = "$url" ]; then set -- "$@" "$dir/served.git"; else set -- "$@" "$a"; fi
  target="$a"
done
"$real" "$@" || exit
[ "$op" = clone ] && exec "$real" -C "$target" remote set-url origin "$url"
exit 0
`;

/**
 * `curl` as the installed git-credential-archon helper calls it, answering for Archon's
 * internal endpoint as the credential-mode file says: the token, a failure that names it
 * (curl -f exits 22 and prints to stderr), or an answer naming it without the `token` field.
 */
const curlScript = (dir: string): string => `#!/bin/sh
dir='${dir}'
cat >/dev/null
token=$(cat "$dir/credential-token")
case "$(cat "$dir/credential-mode")" in
  ok) printf '{"token":"%s"}' "$token" ;;
  fail) echo "curl: (22) The requested URL returned error: 500 (token $token expired)" >&2; exit 22 ;;
  *) printf '{"tok":"%s"}' "$token" ;;
esac
`;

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

/** `gh auth token` prints the token file, or fails echoing it. */
const ghScript = (dir: string): string => `#!/bin/sh
dir='${dir}'
if [ "$(cat "$dir/gh-mode")" = fail ]; then echo "gh: token $(cat "$dir/gh-token") is invalid" >&2; exit 4; fi
cat "$dir/gh-token"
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
  const realGit = Bun.which('git');
  if (!realGit) throw new Error('git is required');
  const stubs = {
    gh: ghScript(fixtureDir),
    git: gitScript(realGit, fixtureDir),
    curl: curlScript(fixtureDir),
  };
  for (const [name, script] of Object.entries(stubs)) {
    writeFileSync(join(binDir, name), script);
    chmodSync(join(binDir, name), 0o755);
  }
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

  // The one-commit bare repository the `git` stub clones from.
  const work = join(root, 'work');
  const barePath = join(fixtureDir, 'served.git');
  await run(['init', '-q', '-b', 'main', work]);
  writeFileSync(join(work, 'README.md'), 'fixture\n');
  await run(['add', '.'], work);
  await run(
    ['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'init'],
    work
  );
  await run(['clone', '-q', '--bare', work, barePath]);

  const answer = async (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
    fakeGitHub(
      input instanceof Request ? new Request(input, init) : new Request(String(input), init)
    );
  fetchStub = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(answer, { preconnect: globalThis.fetch.preconnect })
  );
  writeFileSync(join(root, 'plugin.ts'), pluginScript(fixtureDir, ghe));
});

afterAll(async () => {
  fetchStub.mockRestore();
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
  // The credential the `git` stub requires a fixture-host clone or read to carry.
  setMode('git-expected', token);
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
    'listCodebaseClaims' | 'findCodebaseByRepoUrl' | 'findCodebaseByDefaultCwd' | 'createCodebase'
  > = {
    listCodebaseClaims: async () => [],
    findCodebaseByRepoUrl: async () => null,
    findCodebaseByDefaultCwd: async () => null,
    createCodebase: async input => ({
      id: 'hygiene-codebase',
      kind: 'repo',
      name: input.name,
      repository_url: input.repository_url ?? null,
      default_cwd: input.default_cwd,
      storage_key: null,
      default_branch: input.default_branch ?? null,
      ai_assistant_type: 'claude',
      commands: {},
      created_at: new Date(),
      updated_at: new Date(),
    }),
  };
  return store as Parameters<typeof clone.cloneRepository>[0];
}

function adapter(form: GitHubTokenForm, token: string) {
  return new GitHubAdapter(
    form === 'app' ? { kind: 'app', provider: appProvider() } : { kind: 'pat', token },
    'hygiene-webhook-secret',
    new ConversationLockManager(),
    unusedOperatorDeps,
    'archon',
    { retryDelayMs: () => 0 }
  );
}

function platformContext(): PlatformAdapterContext {
  return {
    lockManager: new ConversationLockManager(),
    botName: 'archon',
    registry: { workflowPlatforms: new Map(), activePlatforms: [] },
    installedChatIds: new Set<string>(),
    operatorDeps: unusedOperatorDeps,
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

/** The fixture host's `acme/widget` as a registered repository project. */
function widgetCodebase() {
  return {
    id: 'widget',
    kind: 'repo' as const,
    name: 'acme/widget',
    repository_url: `${webUrl}/acme/widget.git`,
    default_cwd: join(process.env.ARCHON_HOME ?? '', 'widget'),
    storage_key: null,
    default_branch: null,
    ai_assistant_type: null,
    commands: {},
    created_at: new Date(),
    updated_at: new Date(),
  };
}

/** The App dependency a run's credential resolution takes, minting from the fake host. */
function appInstallations(provider = appProvider()) {
  return {
    resolveInstallationToken: (owner: string, repo: string) =>
      provider.getInstallationToken(owner, repo),
    installCliShim: () => binDir,
    installCredentialHelper: installCredentialHelperScript,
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

function setMode(
  name:
    | 'plugin-mode'
    | 'gh-mode'
    | 'git-mode'
    | 'git-expected'
    | 'credential-mode'
    | 'credential-token',
  mode: string
): void {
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
    name: 'forge call as the App with no gh',
    branches: Object.fromEntries(
      (['ok', 'fail'] as const).map(mode => [
        mode === 'ok' ? 'reads' : 'plugin echoes the token',
        {
          forms: ['app'],
          run: async (token: string, _form: GitHubTokenForm, captured: CapturedOutput) => {
            fake.appToken = token;
            setMode('plugin-mode', mode);
            const { config, env } = forgeOptions();
            const result = await dispatchForge(prView(ghe), {
              config,
              env: { ...env, PATH: '' },
              credentialEnv: {},
              githubApp: githubAppForgeCredential(appProvider),
            });
            captured.record(JSON.stringify(result));
            must(result.credentialSource === 'GitHub App archon-hygiene', 'the App to be used');
            must(result.response.ok === (mode === 'ok'), `the read to be ${mode}`);
          },
        },
      ])
    ),
  },
  {
    name: 'forge call in an App run',
    branches: Object.fromEntries(
      (['ok', 'fail'] as const).map(mode => [
        mode === 'ok' ? 'reads' : 'plugin echoes the fresh token',
        {
          forms: ['app'],
          run: async (token: string, _form: GitHubTokenForm, captured: CapturedOutput) => {
            setMode('plugin-mode', mode);
            const source = Bun.serve({
              hostname: '127.0.0.1',
              port: 0,
              fetch: () => Response.json({ token }),
            });
            try {
              const { config, env } = forgeOptions();
              const result = await dispatchForge(prView(ghe), {
                config,
                env: {
                  ...env,
                  [GIT_CREDENTIAL_PORT_ENV]: String(source.port),
                  [GIT_CREDENTIAL_ENV_KEY]: formatGitCredential(newGitCredential('engine')),
                  [GITHUB_APP_REPO_ENV]: 'acme/widget',
                  [GITHUB_APP_URL_ENV]: webUrl,
                },
                credentialEnv: { GH_TOKEN: 'ghs_from-the-start' },
              });
              captured.record(JSON.stringify(result));
              must(result.credentialSource === "the project's GitHub App", 'the App to be used');
              must(result.response.ok === (mode === 'ok'), `the read to be ${mode}`);
            } finally {
              void source.stop(true);
            }
          },
        },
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
          // As startServer does: App credentials give the provider, which starts App mode.
          const context = platformContext();
          await startPlatformAdapters(context, initializeWorkflowGitHubAppAuth());
          must(
            context.registry.activePlatforms.includes(form === 'app' ? 'GitHub (App)' : 'GitHub'),
            'its mode'
          );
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
            setMode('git-mode', mode);
            const project = {
              ...widgetCodebase(),
              default_cwd: getProjectSourcePath('acme', 'widget'),
            };
            // The registered project, without a database.
            const lock = spyOn(codebaseDb, 'withRegistrationLock').mockImplementation(async work =>
              work([project])
            );
            try {
              const ready = ensureRepoReady(
                webUrl,
                form === 'app' ? { kind: 'app', provider: appProvider() } : { kind: 'pat' },
                'acme',
                'widget',
                'main',
                project,
                false
              );
              if (mode === 'ok') {
                await ready;
                must(existsSync(join(project.default_cwd, '.git')), 'a clone');
              } else {
                const text = errorText(await rejection(captured, ready));
                if (mode === 'deny') must(text.includes('Authentication failed'), 'a denied clone');
                else must(text.includes('remote error: credential'), "git's own failure");
              }
            } finally {
              lock.mockRestore();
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
              setMode('git-mode', mode);
              const cloned = clone.cloneRepository(
                cloneStore(),
                `${webUrl}/acme/widget.git`,
                form === 'app' ? { githubAppAuth: appProvider() } : {}
              );
              if (mode === 'ok') captured.record(JSON.stringify(await cloned));
              else {
                const text = errorText(await rejection(captured, cloned));
                must(text.includes('Failed to clone repository'), 'git to refuse the clone');
              }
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
              setMode('git-mode', mode);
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
            const githubApp = form === 'app' ? () => appInstallations() : undefined;
            const read = createProjectForgeReader({
              discover: () => discoverPlugins({ config, env }),
              dispatch: (request, options) => dispatchForge(request, { ...options, env }),
              credentialEnv: projectCredentialEnv(() => ({
                githubApp,
                store: { getCodebase: async () => null },
              })),
              now: () => new Date('2026-12-01T00:00:00Z'),
            });
            const forge = await read(widgetCodebase(), undefined);
            captured.record(JSON.stringify(forge));
            must(forge.kind === 'forge', 'a forge answer');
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
          const handle = createGitCredentialHandler({
            github: git.resolveGitHubHost(),
            getProjectToken: (project, requested) => provider.getProjectToken(project, requested),
            readRun: async () => null,
            readTurn: async () => null,
            engineCredentialHash: hashGitCredentialSecret(engine.secret),
          });
          const ask = (credential: string) =>
            handle(
              new Request('http://127.0.0.1/git-credential', {
                method: 'POST',
                body: JSON.stringify({
                  protocol: 'http',
                  host: ghe,
                  path: 'acme/widget.git',
                  credential,
                }),
              })
            );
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
              setMode('credential-token', token);
              setMode('credential-mode', mode);
              const helper = Bun.spawn(['sh', installCredentialHelperScript(), 'get'], {
                stdin: new TextEncoder().encode(
                  `protocol=http\nhost=${ghe}\npath=acme/widget.git\n\n`
                ),
                stdout: 'pipe',
                stderr: 'pipe',
                env: {
                  PATH: process.env.PATH,
                  // The `curl` stub answers; the port only has to be valid.
                  ARCHON_GIT_CREDENTIAL_PORT: '3090',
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
          // A running App host serves a git credential source, so the run gets the shim.
          const previousPort = process.env[GIT_CREDENTIAL_PORT_ENV];
          process.env[GIT_CREDENTIAL_PORT_ENV] = '3090';
          try {
            const environment = await resolveWorkflowGithubEnvironment(
              {
                githubApp: () => appInstallations(provider),
                store: { getCodebase: async () => null },
              },
              widgetCodebase(),
              undefined,
              { envVars: {} },
              { unselectedGitHubGit: 'inherit' }
            );
            must(environment.envVars?.GH_TOKEN === token, 'the bot token in the run env');
            captured.record(JSON.stringify(environment.protectedEnvKeys));
          } finally {
            if (previousPort === undefined) delete process.env[GIT_CREDENTIAL_PORT_ENV];
            else process.env[GIT_CREDENTIAL_PORT_ENV] = previousPort;
          }
        },
      },
      'user token used while the App refuses to mint': {
        forms: ['user'],
        run: async (token, _form, captured) => {
          fake.mint = 'refuse';
          const environment = await resolveWorkflowGithubEnvironment(
            {
              githubApp: () => appInstallations(),
              isPerUserGitHubEnabled: () => true,
              getUserGithubToken: async () => token,
              store: { getCodebase: async () => null },
            },
            widgetCodebase(),
            'user-1',
            { envVars: {} },
            { unselectedGitHubGit: 'inherit' }
          );
          must(environment.envVars?.GH_TOKEN === token, 'the user token in the run env');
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

// The `git`, `gh`, `curl` and plugin stand-ins are shell scripts Windows cannot run, and there a
// failure branch passes without the echo it exists to catch. The paths are platform-neutral code.
describe.skipIf(process.platform === 'win32')('no GitHub token path prints a token', () => {
  /** Written by the `git` stub when a fixture-host call carried no token or another one. */
  const mismatch = (): string => join(fixtureDir, 'git-credential-mismatch');
  test.each(CASES)('$where', async ({ where, form, run }) => {
    const home = mkdtempSync(join(root, 'home-'));
    caseEnv(home);
    Object.assign(fake, { appToken: '', mint: 'ok', api: 'ok' });
    setMode('git-mode', 'ok');
    rmSync(join(fixtureDir, 'git-expected'), { force: true });
    rmSync(mismatch(), { force: true });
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
    // A fixture-host git call that did not carry the case's token proves nothing about it.
    if (existsSync(mismatch())) {
      throw new Error(`git on ${where} was not handed the case's token`);
    }
    // The token is not in the failure: the check above would have thrown first.
    if (failure) throw failure;
  });
});

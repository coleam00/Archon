import { resolveGitHubHost, type GitHubHost } from '@archon/git';
import { archonCredentialHelperEnv } from '@archon/git/credential-helper-env';
import { createLogger, resolveProjectStorageKey } from '@archon/paths';
import {
  GH_ENTERPRISE_TOKEN_KEYS,
  GIT_CREDENTIAL_PORT_ENV,
  ghTokenKeysForHost,
} from '@archon/paths/github-token-env';
import { maskRemoteCredentials, parseGitRemote } from '@archon/paths/git-remote';
import { delimiter, join } from 'path';
import { removeArtifactFile, writeArtifactFile } from './artifact-writes';
import {
  MANAGED_PROVIDER_CREDENTIAL_RELATIVE_PATHS,
  type WorkflowDeps,
  type WorkflowEnvironment,
} from './deps';
import type { RunDispatch } from './run-dispatch';
import {
  assertRunCredentials,
  credentialRefusal,
  effectiveDbCredentialValues,
  StoredCredentialDeliveryError,
  type InconclusiveCredentialCheck,
  type RunCredentialRequirement,
} from './run-preflight';
import { GITHUB_TOKEN_KEYS, resolveGithubTokenOverrides } from './utils/github-token-policy';
import {
  type GitHubTokenProject,
  formatGitCredential,
  GIT_CREDENTIAL_ENV_KEY,
  GIT_CREDENTIAL_HASH_METADATA_KEY,
  hashGitCredentialSecret,
  newGitCredential,
} from './run-git-credential-binding';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.executor');
  return cachedLog;
}

/**
 * The `owner/repo` of a codebase's stored remote, which is the raw
 * `git remote get-url origin` value for locally registered repos. Returns null
 * when the remote is not on the GitHub host (`github`: github.com, or the
 * Enterprise Server `GITHUB_URL` names) so the caller can fall through to
 * env-inheritance. The host name alone identifies the repository: an SSH remote
 * of the same server names it too.
 *
 * Throws when the remote is on the GitHub host but is not exactly `owner/repo`, and
 * when an http(s) remote cannot be read, since an HTTP client may still reach
 * github.com through it: falling through there would let nodes run on whatever
 * GitHub credential the host process holds instead of the App installation token.
 * The remote is never in the error: it can embed credentials in its userinfo.
 */
function githubAppRepository(
  remote: string,
  github: GitHubHost
): { owner: string; repo: string } | null {
  const parsed = parseGitRemote(remote);
  if (parsed.kind === 'unrecognized') {
    if (/^\s*https?:/i.test(remote)) throw new Error('Codebase repository URL cannot be read');
    return null;
  }
  const { host, segments } = parsed.remote;
  const githubName = new URL(github.webUrl).hostname;
  if (host !== githubName && !(githubName === 'github.com' && host === 'www.github.com'))
    return null;
  const [owner, name, ...rest] = segments;
  // The parser strips only a lowercase suffix; no GitHub repository name ends in `.GIT`.
  const repo = name?.replace(/\.git$/i, '');
  // `?` and `#` are literal in an SSH path, but no GitHub name holds one; the text after
  // it may be a credential, which a lookup by that name would log.
  if (!owner || !repo || rest.length > 0 || /[?#]/.test(owner + repo)) {
    throw new Error('Codebase repository URL is on the GitHub host but names no owner/repo');
  }
  return { owner, repo };
}

type GithubApp = NonNullable<WorkflowDeps['githubApp']>;

export type WorkflowGithubDeps = Pick<
  WorkflowDeps,
  'isPerUserGitHubEnabled' | 'getUserGithubToken' | 'getUserGithubAuthor'
> & { githubApp?: GithubApp; store: Pick<WorkflowDeps['store'], 'getCodebase'> };

type WorkflowGithubCodebaseRecord = NonNullable<
  Awaited<ReturnType<WorkflowGithubDeps['store']['getCodebase']>>
>;

/** A codebase id, or the record fields that name its GitHub project (`githubAppProject`). */
type WorkflowGithubCodebase =
  | string
  | Pick<WorkflowGithubCodebaseRecord, 'repository_url' | 'kind' | 'name' | 'default_cwd'>;

export async function resolveWorkflowGithubEnvironment(
  deps: WorkflowGithubDeps,
  codebase: WorkflowGithubCodebase | undefined,
  userId: string | undefined,
  environment: WorkflowEnvironment
): Promise<WorkflowEnvironment> {
  // Only App mode reads the codebase: the App token and Archon's helper need it.
  const record = !deps.githubApp
    ? undefined
    : typeof codebase === 'string'
      ? ((await deps.store.getCodebase(codebase)) ?? undefined)
      : codebase;
  const installation = await resolveAppInstallationForWorkflow(deps, record);
  const bot: Record<string, string> = installation ? appTokenEnv(installation) : {};
  const { env: user, protectedKeys: userProtectedKeys } = await resolveUserGithubEnvForWorkflow(
    deps,
    userId
  );
  // The bot's identity applies unless a per-user token or scrub replaced it.
  const botIdentity = user.GH_TOKEN === undefined;
  // Only the App token is refreshed.
  const ghShim =
    installation && botIdentity
      ? resolveGithubCliShimEnv(installation, environment.envVars?.PATH)
      : {};
  const helper = botIdentity
    ? await archonHelperEnv(deps, record, installation, environment.envVars)
    : {};
  return {
    ...environment,
    envVars: { ...environment.envVars, ...bot, ...ghShim, ...helper, ...user },
    protectedEnvKeys: [
      ...new Set([
        ...(environment.protectedEnvKeys ?? []),
        ...Object.keys(bot),
        ...Object.keys(helper),
        ...userProtectedKeys,
      ]),
    ],
  };
}

/**
 * Make git ask Archon's credential helper, and no other, for the GitHub host: for a
 * repository project with an App installation, and for a folder project the install config
 * gives a token reach (a folder without an entry gets nothing). Clearing the inherited
 * helpers matters for a repository too, although its checkout registers Archon's helper:
 * after a push git calls `store` on every helper in the list, so a system or user helper
 * (the macOS keychain, `gh auth git-credential`) would keep the run's installation token
 * where any process of the user can read it.
 */
async function archonHelperEnv(
  deps: WorkflowGithubDeps,
  record: Exclude<WorkflowGithubCodebase, string> | undefined,
  installation: AppInstallation | undefined,
  envVars: Record<string, string> | undefined
): Promise<Record<string, string>> {
  const app = deps.githubApp;
  if (!app || !record) return {};
  if (!installation) {
    const project = githubAppProject(record);
    if (project?.kind !== 'folder' || !(await app.folderHasTokenReach(project.slug))) return {};
  }
  return archonCredentialHelperEnv(app.installCredentialHelper(), { ...process.env, ...envVars });
}

interface AppInstallation {
  token: string;
  repo: string;
  remote: string;
  app: GithubApp;
  github: GitHubHost;
}

/**
 * The installation token in the keys gh reads for the GitHub host: GH_TOKEN and
 * GITHUB_TOKEN always (git's helper and most tools read them), and the Enterprise
 * keys too on an Enterprise Server, where gh reads only those.
 */
function appTokenEnv({ token, github }: AppInstallation): Record<string, string> {
  const keys = ['GH_TOKEN', 'GITHUB_TOKEN'];
  if (ghTokenKeysForHost(new URL(github.webUrl).hostname) === GH_ENTERPRISE_TOKEN_KEYS)
    keys.push(...GH_ENTERPRISE_TOKEN_KEYS);
  return Object.fromEntries(keys.map(key => [key, token]));
}

/**
 * The GitHub App project a codebase's runs act for: a folder project by its storage slug, or
 * the `owner/repo` of a repository project's stored remote on the GitHub host, or null when
 * it has no remote there. Throws when the remote is on the host but names no `owner/repo`
 * (see {@link githubAppRepository}). Dispatch and the git credential source both ask here,
 * so they agree on a run's project.
 */
export function githubAppProject(
  codebase: Pick<WorkflowGithubCodebaseRecord, 'repository_url' | 'kind' | 'name' | 'default_cwd'>,
  github: GitHubHost = resolveGitHubHost()
): GitHubTokenProject | null {
  // The folder key is the project's storage key, so config and storage name it alike.
  const storage = resolveProjectStorageKey(codebase, codebase.default_cwd);
  if (storage.kind === 'folder') return { kind: 'folder', slug: storage.slug };
  const repository = codebase.repository_url
    ? githubAppRepository(codebase.repository_url, github)
    : null;
  return repository ? { kind: 'repository', ...repository } : null;
}

async function resolveAppInstallationForWorkflow(
  deps: WorkflowGithubDeps,
  record: Exclude<WorkflowGithubCodebase, string> | undefined
): Promise<AppInstallation | undefined> {
  const app = deps.githubApp;
  if (!record?.repository_url || !app) return undefined;
  const github = resolveGitHubHost();
  const parsed = githubAppRepository(record.repository_url, github);
  if (!parsed) return undefined;
  const token = await app.resolveInstallationToken(parsed.owner, parsed.repo);
  if (!token) throw new Error('GitHub App token resolution returned no installation token');
  const remote = maskRemoteCredentials(record.repository_url);
  getLog().debug({ remote }, 'workflow.bot_github_token_injected');
  return { token, repo: `${parsed.owner}/${parsed.repo}`, remote, app, github };
}

/**
 * Put the `gh` shim first on the run's PATH so each `gh` call gets a current
 * installation token instead of the dispatch-time one, which can expire
 * mid-run. The shim's only token source is the loopback git credential source, which every
 * App-mode process that executes runs (the server, or the CLI process through its workflow
 * host) starts, so a process without one is a wiring bug: the run fails here, before any
 * node runs, rather than push and call `gh` with a token that expires. Codex shells keep the
 * dispatch token: Codex's shell snapshot restores a fixed PATH, and Archon does not override
 * that provider setting. Windows keeps it too: the shim is a POSIX script, and Windows env
 * keys are case-insensitive, so a PATH key here would sit beside the inherited `Path`.
 */
function resolveGithubCliShimEnv(
  installation: AppInstallation,
  runPath: string | undefined
): Record<string, string> {
  if (process.platform === 'win32') {
    getLog().warn(
      { remote: installation.remote, reason: 'windows_unsupported' },
      'workflow.gh_token_refresh_unavailable'
    );
    return {};
  }
  const port = process.env[GIT_CREDENTIAL_PORT_ENV];
  if (!port)
    throw new Error(
      `GitHub App mode is configured but this process serves no git credential source (${GIT_CREDENTIAL_PORT_ENV} is unset); the run would push and call gh with an expiring token`
    );
  const basePath = runPath ?? process.env.PATH;
  const shimDir = installation.app.installCliShim();
  return {
    PATH: basePath ? `${shimDir}${delimiter}${basePath}` : shimDir,
    [GIT_CREDENTIAL_PORT_ENV]: port,
    ARCHON_GITHUB_APP_REPO: installation.repo,
    ARCHON_GITHUB_APP_URL: installation.github.webUrl,
  };
}

/**
 * A user's GitHub identity overrides (see {@link resolveGithubTokenOverrides}): their token
 * and git helper, the scrub when they have none, or `{}` with per-user GitHub off or no
 * user. A token lookup that fails resolves as no token, so it scrubs.
 */
export async function resolveUserGithubIdentityEnv(
  deps: Pick<WorkflowDeps, 'isPerUserGitHubEnabled' | 'getUserGithubToken'>,
  userId: string | undefined
): Promise<Record<string, string>> {
  const perUserEnabled = deps.isPerUserGitHubEnabled?.() ?? false;
  if (!perUserEnabled) return {};
  let userToken: string | undefined;
  if (userId && deps.getUserGithubToken) {
    try {
      userToken = await deps.getUserGithubToken(userId);
    } catch (err) {
      getLog().warn({ err: err as Error, userId }, 'workflow.user_github_token_resolve_failed');
    }
  }
  return resolveGithubTokenOverrides(perUserEnabled, userId, userToken);
}

/**
 * Resolve per-user GitHub credentials and commit author for a run. When per-user mode is on
 * and the run has an originating user, this routes `gh`/`git push` through the
 * user's personal token — or scrubs the org/bot token when they haven't
 * connected (see {@link resolveGithubTokenOverrides}). Returns {} (no opinion)
 * for server-initiated runs and solo installs, leaving the bot env untouched.
 */
async function resolveUserGithubEnvForWorkflow(
  deps: WorkflowGithubDeps,
  userId: string | undefined
): Promise<{ env: Record<string, string>; protectedKeys: string[] }> {
  const perUserEnabled = deps.isPerUserGitHubEnabled?.() ?? false;
  if (!perUserEnabled) return { env: {}, protectedKeys: [] };
  const env = await resolveUserGithubIdentityEnv(deps, userId);
  // GH_CONFIG_DIR and GIT_CONFIG_PARAMETERS redirect config (the scrub's, or a connected
  // user's git helper, which reads GH_TOKEN at run time); they are not secrets.
  // Protecting them would redact their values from every node's output.
  const protectedKeys = Object.keys(env).filter(key => GITHUB_TOKEN_KEYS.includes(key));
  if (userId && deps.getUserGithubAuthor) {
    const author = await deps.getUserGithubAuthor(userId);
    if (author) {
      env.GIT_AUTHOR_NAME = author.name;
      env.GIT_AUTHOR_EMAIL = author.email;
      protectedKeys.push('GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL');
    }
  }
  return { env, protectedKeys };
}

/**
 * Remove file-delivered credentials left by an earlier invocation of this run.
 * A resume must not keep a readable credential after it has been disconnected
 * or after fresh credential resolution fails.
 */
export async function clearManagedProviderCredentialFiles(artifactsDir: string): Promise<void> {
  await removeEach(managedCredentialPaths(artifactsDir));
}

function managedCredentialPaths(artifactsDir: string): string[] {
  return MANAGED_PROVIDER_CREDENTIAL_RELATIVE_PATHS.map(path => join(artifactsDir, path));
}

/** Remove every path even when one is refused, then throw the first failure. */
async function removeEach(paths: readonly string[]): Promise<void> {
  const failures: unknown[] = [];
  for (const path of paths) {
    try {
      await removeArtifactFile(path);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
}

/**
 * Resolve per-user AI-provider credential env (Phase 2) for a run, and write
 * any file-based deliveries (Pi's `auth.json`) under the run's artifacts
 * directory. Returns the env bag to merge LAST into
 * `config.envVars` so a connected user's keys win over file/db/bot-github
 * env, plus exact credential values for failure-path redaction. Returns empty
 * bags when no userId is present, the deps adapter is absent, or preflight
 * connected no vendor. Delivery and file-write failures stop execution rather
 * than falling back to ambient credentials.
 */
export async function resolveUserProviderEnvForWorkflow(
  deps: Pick<WorkflowDeps, 'getUserProviderEnv'>,
  userId: string | undefined,
  artifactsDir: string,
  requirements: readonly RunCredentialRequirement[],
  connectedVendors: ReadonlySet<string>
): Promise<{ env: Record<string, string>; protectedValues: string[] }> {
  if (!userId || !deps.getUserProviderEnv) {
    return { env: {}, protectedValues: [] };
  }
  // Preflight selects only consumed credentials; delivery must not resolve other vendors.
  const vendors = [...connectedVendors];
  if (vendors.length === 0) return { env: {}, protectedValues: [] };
  let resolved: Awaited<ReturnType<NonNullable<WorkflowDeps['getUserProviderEnv']>>>;
  try {
    resolved = await deps.getUserProviderEnv(userId, artifactsDir, vendors, vendors);
  } catch (error) {
    if (error instanceof StoredCredentialDeliveryError) {
      const requirement = requirements.find(r => r.vendor === error.vendor);
      // Delivery refreshes again at execution start; anything short of usable refuses.
      if (requirement) throw credentialRefusal(requirement, error.status);
    }
    throw new Error('Could not safely deliver required provider credentials');
  }

  const { env, files, protectedValues } = resolved;
  const written: string[] = [];
  try {
    for (const f of files) {
      written.push(f.path);
      await writeArtifactFile(f.path, f.contents, { mode: 0o600 });
    }
  } catch (error) {
    // The error names paths, never contents; the thrown message carries neither.
    getLog().error({ err: error as Error }, 'workflow.provider_credential_write_failed');
    try {
      await removeEach([...written.reverse(), ...managedCredentialPaths(artifactsDir)]);
    } catch (cleanupError) {
      getLog().error({ err: cleanupError as Error }, 'workflow.provider_credential_cleanup_failed');
    }
    throw new Error('Could not safely write provider credential files');
  }

  const envKeys = Object.keys(env);
  if (envKeys.length > 0) {
    getLog().debug({ userId, keys: envKeys }, 'workflow.user_provider_env_injected');
  }
  return { env, protectedValues };
}

/**
 * Layer the run's GitHub and per-user AI-provider credentials onto its prepared config.
 * The environment stays fixed for this execution; resumed segments resolve again through
 * the provider's refresh cache. Runs inside the run's failure boundary, after the
 * artifacts directory exists, because file-based deliveries (Pi's `auth.json`) live under
 * it. Files from an earlier invocation are cleared first, including the Codex `auth.json`
 * older builds wrote: a disconnected credential or failed refresh must not leave stale
 * secrets readable on resume.
 *
 * Provider env is merged LAST into `config.envVars`, so the originating user's keys win
 * over file/db/bot-github env; the no-key path leaves the config byte-for-byte unchanged.
 *
 * A credential check that could not decide does not stop the run; it is recorded as a
 * `credential_check_inconclusive` event carrying the check's evidence.
 */
export async function layerRunCredentials(
  deps: WorkflowDeps,
  dispatch: Pick<RunDispatch, 'prepared' | 'executionUserId' | 'execution'>,
  run: { runId: string; cwd: string; codebaseId: string | undefined; artifactsDir: string },
  withArtifactWrites: <T>(operation: () => T) => T
): Promise<void> {
  const { prepared, executionUserId } = dispatch;
  const { config, dbEnvVars } = prepared;
  Object.assign(
    config,
    await resolveWorkflowGithubEnvironment(deps, run.codebaseId, executionUserId, config)
  );
  const protectedEnvKeys = new Set(config.protectedEnvKeys);
  const gitCredential = deps.githubApp ? await bindRunGitCredential(deps, run.runId) : undefined;
  if (gitCredential !== undefined) {
    config.envVars = { ...config.envVars, [GIT_CREDENTIAL_ENV_KEY]: gitCredential };
    protectedEnvKeys.add(GIT_CREDENTIAL_ENV_KEY);
  }

  const { env: userProviderEnv, protectedValues } = await withArtifactWrites(async () => {
    await clearManagedProviderCredentialFiles(run.artifactsDir);
    const inconclusive = await assertRunCredentials(deps, prepared, {
      cwd: run.cwd,
      execContext: dispatch.execution.execContext,
    });
    const delivered = await resolveUserProviderEnvForWorkflow(
      deps,
      executionUserId,
      run.artifactsDir,
      prepared.requirements,
      prepared.connectedVendors
    );
    // Recorded only once delivery succeeds: the event tells the operator the run started.
    for (const check of inconclusive) await recordInconclusiveCheck(deps, run.runId, check);
    return delivered;
  });
  config.envVars = { ...config.envVars, ...userProviderEnv };
  config.userCredentialEnvKeys = Object.keys(userProviderEnv);
  for (const key of Object.keys(userProviderEnv)) {
    protectedEnvKeys.add(key);
  }
  if (protectedEnvKeys.size > 0) {
    config.protectedEnvKeys = [...protectedEnvKeys];
  }
  // Recomputed rather than appended to preflight's list: GitHub and provider credentials
  // layered above may have replaced a database value, which is then no longer delivered.
  config.protectedCredentialValues = [
    ...new Set([
      ...effectiveDbCredentialValues(dbEnvVars, config.envVars),
      ...protectedValues,
      ...(gitCredential === undefined ? [] : [gitCredential]),
    ]),
  ];
}

/**
 * Give this execution of the run its own credential for Archon's git credential source
 * (see `run-git-credential-binding.ts`), replacing the engine's that the run's processes
 * would otherwise inherit. Each dispatch and resume mints a new one, so processes left
 * from an earlier attempt are refused. Only the hash is stored, in the run's metadata.
 */
async function bindRunGitCredential(deps: WorkflowDeps, runId: string): Promise<string> {
  const credential = newGitCredential(runId);
  const stored = await deps.store.updateWorkflowRunMetadataIfRunning(runId, {
    [GIT_CREDENTIAL_HASH_METADATA_KEY]: hashGitCredentialSecret(credential.secret),
  });
  if (!stored) throw new Error('Could not bind a git credential: the run is no longer running');
  return formatGitCredential(credential);
}

async function recordInconclusiveCheck(
  deps: WorkflowDeps,
  runId: string,
  check: InconclusiveCredentialCheck
): Promise<void> {
  try {
    await deps.store.createWorkflowEvent({
      workflow_run_id: runId,
      event_type: 'credential_check_inconclusive',
      data: { ...check },
    });
  } catch (err) {
    getLog().error(
      { err: err as Error, workflowRunId: runId, eventType: 'credential_check_inconclusive' },
      'workflow_event_persist_failed'
    );
  }
}

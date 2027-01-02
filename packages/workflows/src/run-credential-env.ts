import { tellOperator } from '@archon/paths/operator-warning';
import { resolveGitHubHost, type GitHubHost } from '@archon/git';
import { archonCredentialHelperEnv } from '@archon/git/credential-helper-env';
import { createLogger, resolveProjectStorageKey } from '@archon/paths';
import {
  GH_ENTERPRISE_TOKEN_KEYS,
  GITHUB_APP_REPO_ENV,
  GITHUB_APP_URL_ENV,
  GITHUB_TOKEN_KEYS,
  GIT_AUTHOR_EMAIL_ENV,
  GIT_AUTHOR_NAME_ENV,
  GIT_CREDENTIAL_ENV_KEY,
  GIT_CREDENTIAL_PORT_ENV,
  ghTokenKeysForHost,
} from '@archon/paths/github-token-env';
import { maskRemoteCredentials, parseGitRemote } from '@archon/paths/git-remote';
import { delimiter, join } from 'path';
import { removeArtifactFile } from './artifact-writes';
import {
  type GitHubAppInstallations,
  LEGACY_PROVIDER_CREDENTIAL_RELATIVE_PATHS,
  type WorkflowDeps,
  type WorkflowEnvironment,
} from './deps';
import type { RunDispatch } from './run-dispatch';
import {
  assertRunCredentials,
  credentialRefusal,
  effectiveDbCredentialValues,
  StoredCredentialDeliveryError,
  type PreparedRunAiConfiguration,
} from './run-preflight';
import { resolveGithubTokenOverrides, type UserGithubIdentity } from './utils/github-token-policy';
import {
  type GitHubTokenProject,
  formatGitCredential,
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

export type WorkflowGithubDeps = Pick<
  WorkflowDeps,
  'githubApp' | 'isPerUserGitHubEnabled' | 'getUserGithubToken' | 'getUserGithubAuthor'
> & { store: Pick<WorkflowDeps['store'], 'getCodebase'> };

type WorkflowGithubCodebaseRecord = NonNullable<
  Awaited<ReturnType<WorkflowGithubDeps['store']['getCodebase']>>
>;

/** A codebase id, or the record fields that name its GitHub project (`githubAppProject`). */
type WorkflowGithubCodebase =
  | string
  | Pick<
      WorkflowGithubCodebaseRecord,
      'repository_url' | 'kind' | 'name' | 'default_cwd' | 'storage_key'
    >;

/**
 * What an App-mode env gets for the GitHub host when the resolver selects no helper chain
 * (no App installation for the project, or no codebase record):
 * `'inherit'` keeps the process's own helpers, as a run's nodes and the engine's own reads do;
 * `'refuse'` gets Archon's helper as the only one, which quits git with its reason, so no
 * inherited helper, askpass program or terminal answers as the operator. `'refuse'` is for a
 * process that holds no run git credential: a run's worktree setup.
 */
export type UnselectedGitHubGit = 'inherit' | 'refuse';

/**
 * What {@link resolveRunGithubIdentity} decided. Only with `user: 'none'` does the work act as
 * the App, so only then does it get a credential for Archon's git credential source, which
 * answers with the App's token.
 */
export interface RunGithubIdentity {
  user: UserGithubIdentity['kind'];
  env: Record<string, string>;
  protectedKeys: string[];
}

/**
 * The GitHub identity of a run, or of a chat turn on the same project (`withTurnGithubAccess` in
 * `@archon/core`): its user's token or scrub, else the App's installation token for
 * the project. The user comes first because either answer replaces the App token: an App that
 * is down, or not installed on the repository, must not stop a run that does not use it. An
 * App the run does need still fails it. `envVars` is what the run's env already sets.
 */
export async function resolveRunGithubIdentity(
  deps: WorkflowGithubDeps,
  codebase: WorkflowGithubCodebase | undefined,
  userId: string | undefined,
  envVars: Record<string, string> | undefined,
  options: { unselectedGitHubGit: UnselectedGitHubGit }
): Promise<RunGithubIdentity> {
  const user = await resolveUserGithubEnvForWorkflow(deps, userId);
  const bot =
    user.kind === 'none'
      ? await resolveAppGithubEnv(deps, codebase, envVars, options.unselectedGitHubGit)
      : { env: {}, protectedKeys: [] };
  return {
    user: user.kind,
    env: { ...bot.env, ...user.env },
    protectedKeys: [...bot.protectedKeys, ...user.protectedKeys],
  };
}

/** {@link resolveRunGithubIdentity} layered over `environment`. */
export async function resolveWorkflowGithubEnvironment(
  deps: WorkflowGithubDeps,
  codebase: WorkflowGithubCodebase | undefined,
  userId: string | undefined,
  environment: WorkflowEnvironment,
  options: { unselectedGitHubGit: UnselectedGitHubGit }
): Promise<WorkflowEnvironment> {
  return withGithubIdentity(
    environment,
    await resolveRunGithubIdentity(deps, codebase, userId, environment.envVars, options)
  );
}

function withGithubIdentity(
  environment: WorkflowEnvironment,
  identity: Pick<RunGithubIdentity, 'env' | 'protectedKeys'>
): WorkflowEnvironment {
  return {
    ...environment,
    envVars: { ...environment.envVars, ...identity.env },
    protectedEnvKeys: [
      ...new Set([...(environment.protectedEnvKeys ?? []), ...identity.protectedKeys]),
    ],
  };
}

/** The App's identity for a run: its token, what a fresh one is asked with, and git's helper. */
async function resolveAppGithubEnv(
  deps: WorkflowGithubDeps,
  codebase: WorkflowGithubCodebase | undefined,
  envVars: Record<string, string> | undefined,
  unselected: UnselectedGitHubGit
): Promise<{ env: Record<string, string>; protectedKeys: string[] }> {
  const app = deps.githubApp?.();
  if (!app) return { env: {}, protectedKeys: [] };
  const record =
    typeof codebase === 'string'
      ? ((await deps.store.getCodebase(codebase)) ?? undefined)
      : codebase;
  const installation = await resolveAppInstallationForWorkflow(app, record);
  const token = installation ? appTokenEnv(installation) : {};
  const refresh = installation
    ? { ...appTokenSourceEnv(installation), ...githubCliShimEnv(installation, envVars?.PATH) }
    : {};
  const helper = archonHelperEnv(app, record, installation, envVars, unselected);
  return {
    env: { ...token, ...refresh, ...helper },
    protectedKeys: [...Object.keys(token), ...Object.keys(helper)],
  };
}

/**
 * Make git ask Archon's credential helper, and no other, for the GitHub host: for a
 * repository project with an App installation, and for every folder project. A folder has no
 * remote of its own, so the source enforces its reach: a repository its `tokenRepositories`
 * entry does not list is refused with that remedy, never passed to the operator's helpers.
 * Any other project gets nothing when the caller inherits, and the same helper, which then
 * refuses, when it refuses (see {@link UnselectedGitHubGit}). Clearing the inherited helpers
 * matters for a repository too, although its checkout registers Archon's helper: after a
 * push git calls `store` on every helper in the list, so a system or user helper (the macOS
 * keychain, `gh auth git-credential`) would keep the run's installation token where any
 * process of the user can read it.
 */
function archonHelperEnv(
  app: GitHubAppInstallations,
  record: Exclude<WorkflowGithubCodebase, string> | undefined,
  installation: AppInstallation | undefined,
  envVars: Record<string, string> | undefined,
  unselected: UnselectedGitHubGit
): Record<string, string> {
  const selected =
    installation !== undefined ||
    (record !== undefined && githubAppProject(record)?.kind === 'folder');
  if (!selected && unselected === 'inherit') return {};
  return archonCredentialHelperEnv(app.installCredentialHelper(), { ...process.env, ...envVars });
}

interface AppInstallation {
  token: string;
  repo: string;
  remote: string;
  app: GitHubAppInstallations;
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
 * so they agree on the project of a run or a chat turn.
 */
export function githubAppProject(
  codebase: Pick<
    WorkflowGithubCodebaseRecord,
    'repository_url' | 'kind' | 'name' | 'default_cwd' | 'storage_key'
  >,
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
  app: GitHubAppInstallations,
  record: Exclude<WorkflowGithubCodebase, string> | undefined
): Promise<AppInstallation | undefined> {
  if (!record?.repository_url) return undefined;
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
 * What `archon forge` and the `gh` shim ask the loopback git credential source with: its port,
 * the project and its GitHub host. The token in the env can expire mid-run, and this source is
 * the only place a current one comes from. Every App-mode process that executes runs (the
 * server, or the CLI process through its workflow host) starts one, so a process without one is
 * a wiring bug: the run fails here, before any node runs, rather than push and call GitHub with
 * a token that expires.
 */
function appTokenSourceEnv(installation: AppInstallation): Record<string, string> {
  const port = process.env[GIT_CREDENTIAL_PORT_ENV];
  if (!port)
    throw new Error(
      `GitHub App mode is configured but this process serves no git credential source (${GIT_CREDENTIAL_PORT_ENV} is unset); the run would push and call GitHub with an expiring token`
    );
  return {
    [GIT_CREDENTIAL_PORT_ENV]: port,
    [GITHUB_APP_REPO_ENV]: installation.repo,
    [GITHUB_APP_URL_ENV]: installation.github.webUrl,
  };
}

/**
 * Put the `gh` shim first on the run's PATH so each `gh` call gets a current installation token
 * instead of the dispatch-time one. Two places keep the dispatch token for `gh`, and only for
 * `gh`: a Codex shell, whose snapshot restores a fixed PATH that Archon does not override, and
 * Windows, where the shim, a POSIX script, does not run, and a PATH key here would sit beside
 * the inherited `Path`, since Windows env keys are case-insensitive.
 */
function githubCliShimEnv(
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
  const basePath = runPath ?? process.env.PATH;
  const shimDir = installation.app.installCliShim();
  return { PATH: basePath ? `${shimDir}${delimiter}${basePath}` : shimDir };
}

/**
 * A user's GitHub identity (see {@link resolveGithubTokenOverrides}). A token lookup that
 * fails resolves as no token, so it scrubs.
 */
export async function resolveUserGithubIdentity(
  deps: Pick<WorkflowDeps, 'isPerUserGitHubEnabled' | 'getUserGithubToken'>,
  userId: string | undefined
): Promise<UserGithubIdentity> {
  const perUserEnabled = deps.isPerUserGitHubEnabled?.() ?? false;
  if (!perUserEnabled) return { kind: 'none', env: {} };
  let userToken: string | undefined;
  if (userId && deps.getUserGithubToken) {
    try {
      userToken = await deps.getUserGithubToken(userId);
    } catch (err) {
      getLog().warn({ err: err as Error, userId }, 'workflow.user_github_token_resolve_failed');
      tellOperator(`Your GitHub connection could not be read: ${(err as Error).message}`);
    }
  }
  return resolveGithubTokenOverrides(perUserEnabled, userId, userToken);
}

/**
 * Resolve per-user GitHub credentials and commit author for a run. When per-user mode is on
 * and the run has an originating user, this routes `gh`/`git push` through the
 * user's personal token — or scrubs the org/bot token when they haven't
 * connected (see {@link resolveGithubTokenOverrides}). Its env is {} (no opinion)
 * for server-initiated runs and solo installs, leaving the bot env untouched.
 */
async function resolveUserGithubEnvForWorkflow(
  deps: WorkflowGithubDeps,
  userId: string | undefined
): Promise<UserGithubIdentity & { protectedKeys: string[] }> {
  const perUserEnabled = deps.isPerUserGitHubEnabled?.() ?? false;
  if (!perUserEnabled) return { kind: 'none', env: {}, protectedKeys: [] };
  const { kind, env } = await resolveUserGithubIdentity(deps, userId);
  // GH_CONFIG_DIR and GIT_CONFIG_PARAMETERS redirect config (the scrub's, or a connected
  // user's git helper, which reads GH_TOKEN at run time); they are not secrets.
  // Protecting them would redact their values from every node's output.
  const protectedKeys = Object.keys(env).filter(key => GITHUB_TOKEN_KEYS.includes(key));
  if (userId && deps.getUserGithubAuthor) {
    const author = await deps.getUserGithubAuthor(userId);
    if (author) {
      env[GIT_AUTHOR_NAME_ENV] = author.name;
      env[GIT_AUTHOR_EMAIL_ENV] = author.email;
      protectedKeys.push(GIT_AUTHOR_NAME_ENV, GIT_AUTHOR_EMAIL_ENV);
    }
  }
  return { kind, env, protectedKeys };
}

/**
 * Remove credential files an older build wrote into this run's artifacts dir. Delivery
 * no longer writes any, but a run that build started can be resumed here, and its
 * agents' shells must not find a readable grant.
 */
export async function clearManagedProviderCredentialFiles(artifactsDir: string): Promise<void> {
  await removeEach(LEGACY_PROVIDER_CREDENTIAL_RELATIVE_PATHS.map(path => join(artifactsDir, path)));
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
 * Deliver the stored credentials this execution selected (`prepared.credentialSources`) to
 * the run's AI-node providers: what each provider's requests carry, and exact credential
 * values for failure-path redaction. Nothing is written to disk. Delivers by name and never
 * selects again, so the run spends what preflight chose at this start or resume. A named
 * credential that vanished or cannot be used refuses the run rather than letting a provider
 * fall back to another account.
 */
export async function deliverRunProviderCredentials(
  deps: Pick<WorkflowDeps, 'deliverRunCredentials'>,
  prepared: Pick<PreparedRunAiConfiguration, 'requirements' | 'credentialSources'>
): Promise<RunCredentialDelivery> {
  const selected = new Map<string, string>();
  for (const source of prepared.credentialSources) {
    if (source.source === 'archon') selected.set(source.vendor, source.name);
  }
  if (selected.size === 0) return NO_DELIVERY;
  // Skipping delivery would let the provider spend its own login instead of the selection.
  const deliver = deps.deliverRunCredentials;
  if (!deliver) throw new Error('This host selected stored credentials it cannot deliver');
  let resolved: RunCredentialDelivery;
  try {
    const destinations = [...new Set(prepared.requirements.map(r => r.provider))];
    resolved = await deliver(
      [...selected].map(([vendor, name]) => ({ vendor, name })),
      destinations
    );
  } catch (error) {
    if (error instanceof StoredCredentialDeliveryError) {
      const requirement = prepared.requirements.find(r => r.vendor === error.vendor);
      // Delivery refreshes again at execution start; anything short of usable refuses.
      if (requirement) throw credentialRefusal(requirement, error.status);
    }
    throw new Error('Could not safely deliver required provider credentials');
  }

  // Names only: env keys and vendors per provider, never a value.
  const delivered = Object.entries(resolved.providers).map(([provider, delivery]) => ({
    provider,
    keys: Object.keys(delivery.env),
    vendors: delivery.userCredentials.map(credential => credential.vendor),
  }));
  if (delivered.length > 0) {
    getLog().debug({ delivered }, 'workflow.provider_credentials_delivered');
  }
  return resolved;
}

type RunCredentialDelivery = Awaited<
  ReturnType<NonNullable<WorkflowDeps['deliverRunCredentials']>>
>;
const NO_DELIVERY: RunCredentialDelivery = { providers: {}, protectedValues: [] };

/**
 * Layer the run's GitHub and AI-provider credentials onto its prepared config.
 * The environment stays fixed for this execution; resumed segments resolve again through
 * the provider's refresh cache. Runs inside the run's failure boundary, after the
 * artifacts directory exists: credential files older builds wrote there (Pi's and Codex's
 * `auth.json`) are cleared first, so a run resumed by this build leaves no stale secret
 * readable.
 *
 * The selected stored credentials go to `config.providerCredentials`, never to
 * `config.envVars`: each provider's AI-node requests carry its own delivery, laid over the
 * run env so the selected credential wins, and no shell, script or other provider sees it.
 * The no-key path leaves the config byte-for-byte unchanged.
 *
 * A credential check that could not decide does not stop the run; it is recorded as a
 * `credential_check_inconclusive` event carrying the check's evidence. A model listing that
 * could not be read, so efforts went unchecked, is recorded as `model_effort_check_inconclusive`.
 * Each invocation (start
 * and every resume) records which credential every provider spends as a
 * `run_credential_sources` event, once delivery succeeds.
 */
export async function layerRunCredentials(
  deps: WorkflowDeps,
  dispatch: Pick<RunDispatch, 'prepared' | 'executionUserId' | 'execution'>,
  run: { runId: string; cwd: string; codebaseId: string | undefined; artifactsDir: string },
  withArtifactWrites: <T>(operation: () => T) => T
): Promise<void> {
  const { prepared, executionUserId } = dispatch;
  const { config, dbEnvVars } = prepared;
  const identity = await resolveRunGithubIdentity(
    deps,
    run.codebaseId,
    executionUserId,
    config.envVars,
    { unselectedGitHubGit: 'inherit' }
  );
  Object.assign(config, withGithubIdentity(config, identity));
  const protectedEnvKeys = new Set(config.protectedEnvKeys);
  const gitCredential = deps.githubApp?.()
    ? await bindRunGitCredential(deps, run.runId, identity)
    : undefined;
  if (gitCredential !== undefined) {
    config.envVars = { ...config.envVars, [GIT_CREDENTIAL_ENV_KEY]: gitCredential };
    protectedEnvKeys.add(GIT_CREDENTIAL_ENV_KEY);
  }

  const { providers, protectedValues } = await withArtifactWrites(async () => {
    await clearManagedProviderCredentialFiles(run.artifactsDir);
    const notes = await assertRunCredentials(deps, prepared, {
      cwd: run.cwd,
      execContext: dispatch.execution.execContext,
    });
    const delivered = await deliverRunProviderCredentials(deps, prepared);
    // Recorded only once delivery succeeds: the event tells the operator the run started.
    for (const check of notes.credentials) {
      await recordPreflightNote(deps, run.runId, 'credential_check_inconclusive', { ...check });
    }
    for (const listing of notes.modelListings) {
      await recordPreflightNote(deps, run.runId, 'model_effort_check_inconclusive', {
        ...listing,
      });
    }
    // Unlike the inconclusive check, this write is not best-effort: a failure propagates
    // through the run's failure boundary, so no node runs without a record of which
    // credential it spends.
    if (prepared.credentialSources.length > 0) {
      await deps.store.persistWorkflowEvent({
        workflow_run_id: run.runId,
        event_type: 'run_credential_sources',
        data: { credentials: prepared.credentialSources },
      });
    }
    return delivered;
  });
  if (Object.keys(providers).length > 0) config.providerCredentials = providers;
  config.credentialSources = prepared.credentialSources;
  if (protectedEnvKeys.size > 0) {
    config.protectedEnvKeys = [...protectedEnvKeys];
  }
  // Recomputed rather than appended to preflight's list: GitHub and provider credentials
  // layered above may have replaced a database value, which is then no longer delivered.
  config.protectedCredentialValues = [
    ...new Set([
      ...effectiveDbCredentialValues(dbEnvVars, config.envVars),
      ...protectedValues,
      ...(gitCredential ? [gitCredential] : []),
    ]),
  ];
}

/**
 * Give this execution of the run its own credential for Archon's git credential source
 * (see `run-git-credential-binding.ts`), replacing the engine's that the run's processes
 * would otherwise inherit. Each dispatch and resume mints a new one, so processes left
 * from an earlier attempt are refused. Only the hash is stored, in the run's metadata.
 * An execution that does not act as the App gets an empty one and stores no hash: empty, since
 * leaving the key out would let its processes inherit the engine's.
 */
async function bindRunGitCredential(
  deps: WorkflowDeps,
  runId: string,
  identity: Pick<RunGithubIdentity, 'user'>
): Promise<string> {
  const credential = identity.user === 'none' ? newGitCredential(runId) : null;
  const stored = await deps.store.updateWorkflowRunMetadataIfRunning(runId, {
    [GIT_CREDENTIAL_HASH_METADATA_KEY]: credential && hashGitCredentialSecret(credential.secret),
  });
  if (!stored) throw new Error('Could not bind a git credential: the run is no longer running');
  return credential ? formatGitCredential(credential) : '';
}

/** Best-effort: the run started either way, and the warning is in the log too. */
async function recordPreflightNote(
  deps: WorkflowDeps,
  runId: string,
  eventType: 'credential_check_inconclusive' | 'model_effort_check_inconclusive',
  data: Record<string, unknown>
): Promise<void> {
  try {
    await deps.store.createWorkflowEvent({ workflow_run_id: runId, event_type: eventType, data });
  } catch (err) {
    getLog().error(
      { err: err as Error, workflowRunId: runId, eventType },
      'workflow_event_persist_failed'
    );
  }
}

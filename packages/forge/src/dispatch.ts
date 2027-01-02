import { join } from 'node:path';
import { z } from 'zod';
import {
  PR_PUSH_HOST_TIMEOUT_MS,
  forgeAuditResponse,
  forgeOperationAuditSchema,
  forgeRequestSchema,
  forgeResponseSchema,
  isMutationRequest,
  mutationTarget,
  mutationAttempt,
  type ForgeAccessRefusalKind,
  type ForgeError,
  type ForgeRequest,
  type ForgeResponse,
  type PluginMetadata,
} from './operations';
import { type RepoRef } from './identity';
import { neededCapabilities } from './needed-capabilities';
import {
  discoverPlugins,
  PluginDiscoveryError,
  repoClaim,
  remoteDispatchHosts,
  unboundClaim,
  unselectedClaim,
  type DispatchHosts,
  type DiscoveredPlugin,
  type PluginDiscovery,
  type SourcePlugin,
} from './discovery';
import { ForgeConfigError, normalizeHost, type ForgePluginConfig } from './plugin-config';
import { remoteHost } from './remote-url';
import { relayStderr, runPluginProcess, type PluginProcessResult } from './plugin-process';
import { type LimitWaitEnd, retryRead, waitOutLimit } from './repeat';
export { neededCapabilities } from './needed-capabilities';
export { FORGE_PLUGIN_TIMEOUT_MS } from './plugin-process';
export type { LimitWaitEnd } from './repeat';
import { withTextMasked } from './authored-text';
import { callAsApp, type GitHubAppForHost, selectCredential } from './credentials';
export type { GitHubAppCredential, GitHubAppForHost } from './credentials';
import { GH_DOTCOM_TOKEN_KEYS } from '@archon/paths/github-token-env';
import { matchesForgeOperationResponse, mismatchedResultField, storedBody } from './response-match';

export type ForgeOperationAudit = z.infer<typeof forgeOperationAuditSchema>;
export interface ForgeDispatchResult {
  response: ForgeResponse;
  plugin: Pick<PluginMetadata, 'name' | 'version'> | null;
  audit: ForgeOperationAudit;
  credentialSource?: string;
  /**
   * The operator's next step for a `no_credential` answer, as `checkForgeAccess` gives it.
   * It is beside the response because the host decides it: no plugin sends it and no audit
   * stores it.
   */
  remedy?: string;
}

/**
 * A dispatch-level failure.
 *
 * `outcome` says whether the plugin could have written anything before the failure:
 * `refused` only where nothing ran, `outcome_unknown` once a process was launched
 * and its result was lost. A reader may never widen that in the other direction.
 */
function errorResponse(
  request: ForgeRequest,
  error: ForgeError,
  outcome: 'refused' | 'outcome_unknown' = 'refused'
): ForgeResponse {
  return {
    operationId: request.operationId,
    ok: false,
    error,
    ...(isMutationRequest(request)
      ? {
          mutation: {
            op: request.op,
            target: mutationTarget(request),
            outcome,
            ...mutationAttempt(request),
          },
        }
      : {}),
  };
}

function requestRepo(request: Exclude<ForgeRequest, { op: 'resolve' }>): RepoRef {
  if ('repo' in request) return request.repo;
  if (request.op === 'pr.view')
    return request.selector.kind === 'head' ? request.selector.repo : request.selector.ref.repo;
  if ('subject' in request) return request.subject.ref.repo;
  return request.ref.repo;
}

function requestTarget(
  request: ForgeRequest,
  response?: ForgeResponse
): ForgeOperationAudit['target'] {
  if ('repo' in request) return request.repo;
  if (request.op === 'pr.view')
    return request.selector.kind === 'head' ? request.selector.repo : request.selector.ref;
  if ('subject' in request) return request.subject.ref;
  if (request.op !== 'resolve') return request.ref;
  if (
    response?.ok &&
    response.result.op === 'resolve' &&
    response.result.value.kind === 'resolved'
  ) {
    return response.result.value.repo;
  }
  return null;
}

/** The hosts one dispatch reads: the identity the plugin answers with, and the claim that selected it. */
function dispatchHosts(
  discovery: PluginDiscovery,
  request: ForgeRequest,
  host: string
): DispatchHosts {
  if (request.op !== 'resolve') {
    return { repository: host, selected: repoClaim(requestRepo(request), host) };
  }
  if (request.remote === null) return { repository: host, selected: host };
  return remoteDispatchHosts(discovery, request.remote, host);
}

/**
 * A resolved repository keeps the identity the plugin answered with. An alias host is not a
 * claim of its own, so its repository carries the canonical host's; an explicit-port authority
 * whose plugin came from its bare host's claim keeps that claim. Only `claimHost` is written;
 * a marker a plugin answers is not carried into the reference.
 */
function retainHostClaim(response: ForgeResponse, hosts: DispatchHosts): ForgeResponse {
  if (!response.ok || response.result.op !== 'resolve' || response.result.value.kind !== 'resolved')
    return response;
  const value = response.result.value;
  const host =
    normalizeHost(value.repo.host) === hosts.repository ? value.repo.host : hosts.repository;
  const claimHost = hosts.selected === hosts.repository ? undefined : hosts.selected;
  const repo = { host, path: value.repo.path, claimHost };
  return { ...response, result: { op: 'resolve', value: { ...value, repo } } };
}

function discoveryFailure(error: unknown): ForgeError {
  if (error instanceof ForgeConfigError) return { kind: 'process_failed', message: error.message };
  return error instanceof PluginDiscoveryError
    ? { kind: error.kind, message: error.message }
    : { kind: 'process_failed', message: 'forge plugin discovery failed' };
}

interface DispatchOptions {
  config?: ForgePluginConfig;
  env?: NodeJS.ProcessEnv;
  credentialEnv?: NodeJS.ProcessEnv;
  /**
   * `credentialEnv` is a run environment Archon resolved: the GitHub App project, and the port
   * and credential its token is asked with, are read from it, else from `env`. `archon forge`
   * layers the repository's `.archon/.env` into `credentialEnv`, which must not pick them.
   */
  appRefreshInCredentialEnv?: boolean;
  /**
   * The install's GitHub App, used without a `gh` login. It reaches all the App serves: a caller that
   * can be a run gives it only to `archon forge check`, which returns no content, and outside a run.
   */
  githubApp?: GitHubAppForHost;
  discovery?: PluginDiscovery;
  /** Passed to `discoverPlugins`; the host owns where installed plugins live. */
  pluginsDir?: string;
  /** Passed to `discoverPlugins`; set only by a host running from source. */
  sourcePlugins?: readonly SourcePlugin[];
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  /** Where each plugin may keep answers to reads, to reuse one the forge confirms is current.
   * Given only by a caller whose reads decide no write; absent, every read is full. */
  readCacheDir?: string;
  /** How the host waits between repeats of a read; tests replace it so they do not sleep. */
  sleep?: (ms: number) => Promise<unknown>;
  /** The clock the rate-limit wait reads; tests replace it, as they do `sleep`. */
  now?: () => number;
  /** How the host waits out a rate limit; `interrupted` answers the refusal, unsent again. */
  waitForLimit?: (ms: number) => Promise<LimitWaitEnd>;
  /** The longest rate-limit wait the caller can host (65 min by default); longer answers at once. */
  limitWaitCapMs?: number;
  /**
   * Given only by a run-owned caller. Its presence turns the rate-limit wait on. It
   * receives the refused attempt's audit, with `limitWait.until` set, before the host
   * waits. If it throws, the host does not wait and answers with the refusal, because a
   * wait nobody can see must not happen.
   */
  onLimitWait?: (refused: ForgeOperationAudit) => Promise<void>;
}

interface Dispatched extends Pick<ForgeOperationAudit, 'bodyStored' | 'textMasked'> {
  response: ForgeResponse;
  retries?: number;
  plugin: ForgeDispatchResult['plugin'];
  credentialSource?: string;
  remedy?: string;
}

type OperationCredential = Awaited<ReturnType<typeof selectCredential>>;

export async function dispatchForge(
  input: ForgeRequest,
  options: DispatchOptions = {}
): Promise<ForgeDispatchResult> {
  const request = forgeRequestSchema.parse(input);
  const send = (): Promise<ForgeDispatchResult> => dispatchOnce(request, options);
  return waitOutLimit(request, await send(), options, send);
}

async function dispatchOnce(
  request: ForgeRequest,
  options: DispatchOptions
): Promise<ForgeDispatchResult> {
  const started = performance.now();
  const dispatched = await dispatch(request, options);
  const { plugin, credentialSource, remedy: nextStep, retries = 0 } = dispatched;
  const response = named(request, dispatched.response, retries);
  const audit = forgeOperationAuditSchema.parse({
    operationId: request.operationId,
    operation: request.op,
    target: requestTarget(request, response),
    plugin,
    result: forgeAuditResponse(response),
    retries,
    durationMs: Math.max(0, performance.now() - started),
    bodyStored: dispatched.bodyStored,
    textMasked: dispatched.textMasked,
  });
  return {
    response,
    plugin,
    audit,
    ...(credentialSource ? { credentialSource } : {}),
    ...(nextStep ? { remedy: nextStep } : {}),
  };
}

async function dispatch(request: ForgeRequest, options: DispatchOptions): Promise<Dispatched> {
  const host =
    request.op === 'resolve'
      ? remoteHost(request.remote)
      : normalizeHost(requestRepo(request).host);
  if (request.op === 'resolve' && !host) return { response: noForge(request), plugin: null };
  let discovery: PluginDiscovery;
  try {
    discovery = await discover(options);
  } catch (error) {
    return { response: errorResponse(request, discoveryFailure(error)), plugin: null };
  }
  const hosts = dispatchHosts(discovery, request, host ?? '');
  const unbound =
    request.op === 'resolve' ? undefined : unboundClaim(discovery, requestRepo(request));
  if (unbound) return { response: errorResponse(request, unbound), plugin: null };
  const plugin = discovery.byHost.get(hosts.selected);
  if (!plugin) {
    return { response: unclaimedHost(request, discovery, hosts.selected, host), plugin: null };
  }
  const identity = { name: plugin.metadata.name, version: plugin.metadata.version };
  const refusal = refuseBeforeRun(request, plugin.metadata);
  if (refusal) return { response: errorResponse(request, refusal), plugin: identity };
  const credential: OperationCredential =
    request.op === 'resolve'
      ? { kind: 'none' }
      : await pluginCredential(plugin, discovery, hosts, requestRepo(request).path, options);
  if (credential.kind === 'failed' || credential.kind === 'missing') {
    const response = errorResponse(request, credentialFailure(credential));
    return {
      response,
      plugin: identity,
      remedy: credentialRemedy(response, plugin, discovery, hosts.selected),
    };
  }
  // After the credential is selected, so its own token is one of the secrets masked. An App
  // token is masked from its mint on.
  const { sent, textMasked } = withTextMasked(request);
  const run = async (operation: ForgeRequest): Promise<ForgeResponse> => {
    const call = (token?: string) => runOperation(operation, plugin, token, hosts, options);
    if (credential.kind !== 'app' || operation.op === 'resolve')
      return call(credential.kind === 'selected' ? credential.token : undefined);
    const answer = await callAsApp(credential, requestRepo(operation), call);
    return 'error' in answer ? errorResponse(operation, answer.error) : answer.response;
  };
  // A mutation runs once: a temporary failure can arrive after the forge applied it.
  const outcome = isMutationRequest(request)
    ? { response: await run(sent) }
    : await retryRead(request, run, options.sleep ?? Bun.sleep);
  return {
    ...outcome,
    bodyStored: storedBody(sent, outcome.response),
    textMasked,
    plugin: identity,
    credentialSource: 'source' in credential ? credential.source : undefined,
    // A plugin that reads its own login answers `no_credential` itself.
    remedy: credentialRemedy(outcome.response, plugin, discovery, hosts.selected),
  };
}

/** A failure names its operation and subject, so its reader knows what it was about. */
function named(request: ForgeRequest, response: ForgeResponse, retries: number): ForgeResponse {
  if (response.ok) return response;
  const target = requestTarget(request);
  const repo = target && ('repo' in target ? target.repo : target);
  const subject = repo
    ? ` on ${repo.host}/${repo.path}${target && 'number' in target ? `#${String(target.number)}` : ''}`
    : '';
  const repeated = retries > 0 ? `, retried ${String(retries)} times` : '';
  return {
    ...response,
    error: {
      ...response.error,
      message: `${response.error.message} (${request.op}${subject}${repeated})`,
    },
  };
}

function noForge(request: ForgeRequest): ForgeResponse {
  return {
    operationId: request.operationId,
    ok: true,
    result: { op: 'resolve', value: { kind: 'none', forge: 'none' } },
  };
}

function unclaimedHost(
  request: ForgeRequest,
  discovery: PluginDiscovery,
  selectedHost: string,
  host: string | undefined
): ForgeResponse {
  const remote = request.op === 'resolve' ? request.remote : null;
  const unselected = unselectedClaim(discovery, selectedHost, remote);
  if (unselected) return errorResponse(request, unselected);
  if (request.op === 'resolve') return noForge(request);
  return errorResponse(request, {
    kind: 'no_plugin_for_host',
    message: `no forge plugin claims ${host}`,
  });
}

/** What the plugin's own metadata refuses, decided before any process runs. */
function refuseBeforeRun(request: ForgeRequest, metadata: PluginMetadata): ForgeError | undefined {
  const missing = neededCapabilities(request).find(
    ({ capability }) => !metadata.capabilities.includes(capability)
  );
  if (missing)
    return {
      kind: 'unsupported_op',
      message: `plugin ${metadata.name} does not ${missing.lacking}`,
    };
  if (request.op !== 'pr.merge') return undefined;
  const enforced = metadata.mutationConditions?.['pr.merge'];
  if (
    Object.keys(request.conditions).some(key => !enforced?.some(condition => condition === key))
  ) {
    return {
      kind: 'unsupported_op',
      message: 'Plugin does not enforce the requested merge conditions',
    };
  }
  return undefined;
}

function pluginCredential(
  plugin: DiscoveredPlugin,
  discovery: PluginDiscovery,
  hosts: Pick<DispatchHosts, 'repository' | 'selected'>,
  repository: string | undefined,
  options: DispatchOptions
): Promise<OperationCredential> {
  const { env = process.env, credentialEnv = env } = options;
  return selectCredential({
    ...credentialEnvNames(plugin, discovery, hosts.selected),
    host: hosts.selected,
    repository,
    credentialEnv,
    hostEnv: env,
    appEnv: options.appRefreshInCredentialEnv ? credentialEnv : env,
    // By the repository's own host: where a credential is sent depends on it, not on the claim.
    appForHost: () => options.githubApp?.(hosts.repository),
  });
}

/**
 * The environment variables a plugin's credential is read from: a `token_env` configured
 * under `forge.hosts` or `forge.plugins` replaces the plugin's own list.
 */
function credentialEnvNames(
  plugin: DiscoveredPlugin,
  discovery: PluginDiscovery,
  selectedHost: string
): { names: readonly string[]; override?: string; github: boolean } {
  const metadata = plugin.metadata;
  const override =
    discovery.hostConfig.get(selectedHost)?.token_env ??
    discovery.pluginTokenEnv.get(metadata.name);
  if (override) return { names: [override], override, github: false };
  const github =
    metadata.forge === 'github' &&
    metadata.token_env.length > 0 &&
    metadata.token_env.every(name => GH_DOTCOM_TOKEN_KEYS.some(key => key === name));
  return { names: github ? GH_DOTCOM_TOKEN_KEYS : metadata.token_env, github };
}

function credentialFailure(
  credential: Extract<OperationCredential, { kind: 'missing' | 'failed' }>
): ForgeError {
  return {
    kind: credential.kind === 'failed' ? 'process_failed' : 'no_credential',
    message: credential.message,
  };
}

/** The next step for an answer of `no_credential`, for the variables this dispatch read. */
function credentialRemedy(
  response: ForgeResponse,
  plugin: DiscoveredPlugin,
  discovery: PluginDiscovery,
  selectedHost: string
): string | undefined {
  if (response.ok || response.error.kind !== 'no_credential') return undefined;
  const { override } = credentialEnvNames(plugin, discovery, selectedHost);
  return remedy('no_credential', plugin, override);
}

/** The one discovery every dispatch and preflight path runs, so they load the same plugins. */
function discover(options: DispatchOptions): Promise<PluginDiscovery> | PluginDiscovery {
  return (
    options.discovery ??
    discoverPlugins({
      config: options.config,
      env: options.env,
      pluginsDir: options.pluginsDir,
      sourcePlugins: options.sourcePlugins,
      timeoutMs: options.timeoutMs,
      maxOutputBytes: options.maxOutputBytes,
    })
  );
}

/** What a preflight learns about one forge: the plugin that serves it, or why a run cannot use it. */
export type ForgeAccessCheck =
  | {
      ok: true;
      host: string;
      plugin: NonNullable<ForgeDispatchResult['plugin']>;
      credentialSource?: string;
    }
  | { ok: false; error: ForgeError; unsupported?: string[]; remedy?: string };

/**
 * A head no pull request uses: the read asks for its pull request, which the forge answers
 * with none when the credential may read the repository's pull requests.
 */
const ACCESS_READ_HEAD = 'archon-forge-check';

/**
 * Whether a forge operation could start: a plugin claims the forge, it advertises every
 * capability in `operations`, its credential resolves, and the forge accepts that
 * credential for the repository. The forge is `host`, `repo`'s host, or the plugin a
 * `resolve` of `remote` selects. A `remote` or `repo` check whose plugin advertises `pr.view`
 * then makes one read, a `pr.view` by head (after a `resolve` of a remote to its
 * repository), so a rejected or blind credential is refused. The read lists pull requests,
 * so on GitHub it needs pull-request read on the repository: a credential without it is
 * refused, even when the run's own operations would not need it. Without `pr.view` the
 * check stops after the credential resolves. A `host` check names no repository and runs no
 * plugin operation; where the GitHub App is the credential, it does not show that the App is
 * installed on any repository.
 * No check proves what the credential may write. A refusal the operator can fix carries
 * their next step.
 */
export async function checkForgeAccess(
  request: { host?: string; remote?: string; repo?: RepoRef; operations: readonly string[] },
  options: DispatchOptions = {}
): Promise<ForgeAccessCheck> {
  const own = accessHost(request);
  if (!own) {
    // The remote is not echoed: its URL can carry a credential in its userinfo.
    return refused({ kind: 'no_plugin_for_host', message: 'the remote names no forge host' });
  }
  let discovery: PluginDiscovery;
  try {
    discovery = await discover(options);
  } catch (error) {
    return { ok: false, error: discoveryFailure(error) };
  }
  const unbound = request.repo === undefined ? undefined : unboundClaim(discovery, request.repo);
  if (unbound) return { ok: false, error: unbound };
  const host = accessClaim(discovery, request, own);
  const plugin = discovery.byHost.get(host);
  if (!plugin) {
    const unselected = unselectedClaim(discovery, host, request.remote ?? null);
    return unselected
      ? { ok: false, error: unselected }
      : refused({ kind: 'no_plugin_for_host', message: `no forge plugin claims ${host}` });
  }
  const { name, version, capabilities } = plugin.metadata;
  const unsupported = request.operations.filter(operation => !capabilities.includes(operation));
  if (unsupported.length > 0) {
    return {
      ...refused(
        {
          kind: 'unsupported_op',
          message: `plugin ${name} ${version} does not support ${unsupported.join(', ')}`,
        },
        plugin
      ),
      unsupported,
    };
  }
  const credential = await pluginCredential(
    plugin,
    discovery,
    { repository: own, selected: host },
    request.repo?.path,
    options
  );
  if (credential.kind === 'failed') return { ok: false, error: credentialFailure(credential) };
  if (credential.kind === 'missing') {
    return refused(
      { kind: 'no_credential', message: credential.message },
      plugin,
      credentialEnvNames(plugin, discovery, host).override
    );
  }
  const passed = {
    ok: true as const,
    host,
    plugin: { name, version },
    ...('source' in credential ? { credentialSource: credential.source } : {}),
  };
  // A `host` check names no repository, and a plugin without `pr.view` has no read to
  // serve: both stop at the credential.
  if (request.host !== undefined || !capabilities.includes('pr.view')) return passed;
  return readRepository(request, passed, { ...options, discovery });
}

/**
 * The check's one read: a `pr.view` by head of the repository, which a `remote` names
 * through a `resolve`. The forge's own read path runs it, so its retries and response
 * checks are those of every forge read.
 */
async function readRepository(
  request: { remote?: string; repo?: RepoRef },
  passed: Extract<ForgeAccessCheck, { ok: true }>,
  options: DispatchOptions
): Promise<ForgeAccessCheck> {
  let repo = request.repo;
  if (repo === undefined) {
    const { response, remedy: nextStep } = await dispatch(
      { operationId: crypto.randomUUID(), op: 'resolve', remote: request.remote ?? null },
      options
    );
    if (!response.ok) return { ok: false, error: response.error, remedy: nextStep };
    if (response.result.op !== 'resolve' || response.result.value.kind !== 'resolved') {
      return refused({
        kind: 'no_plugin_for_host',
        message: 'the remote names no forge repository',
      });
    }
    repo = response.result.value.repo;
  }
  const read: ForgeRequest = {
    operationId: crypto.randomUUID(),
    op: 'pr.view',
    selector: { kind: 'head', repo, headRepo: repo, head: ACCESS_READ_HEAD },
  };
  const { response, remedy: nextStep, retries = 0 } = await dispatch(read, options);
  const answer = named(read, response, retries);
  if (answer.ok) return passed;
  const { error } = answer;
  if (error.kind === 'authorization') {
    const source = passed.credentialSource ? ` from ${passed.credentialSource}` : '';
    return {
      ok: false,
      error,
      remedy: `The forge rejected the credential${source} for the check's pull-request read: give it read access to the repository's pull requests, replace or refresh it, or connect your GitHub identity again when per-user GitHub is on.`,
    };
  }
  if (error.kind === 'not_found') {
    return {
      ok: false,
      error,
      remedy: `The credential cannot see ${repo.host}/${repo.path}, or the repository does not exist: check the repository and the credential's access to it.`,
    };
  }
  return { ok: false, error, remedy: nextStep };
}

/** The forge's own host for a check, as `dispatch` reads it for the same remote or repository. */
function accessHost(request: {
  host?: string;
  remote?: string;
  repo?: RepoRef;
}): string | undefined {
  if (request.remote !== undefined) return remoteHost(request.remote);
  return normalizeHost(request.repo?.host ?? request.host ?? '') || undefined;
}

/** The claim whose plugin a check selects: the rule `dispatchHosts` applies to a dispatch. */
function accessClaim(
  discovery: PluginDiscovery,
  request: { remote?: string; repo?: RepoRef },
  own: string
): string {
  if (request.remote !== undefined) {
    return remoteDispatchHosts(discovery, request.remote, own).selected;
  }
  return request.repo ? repoClaim(request.repo, own) : own;
}

type PreReadRefusalKind = Exclude<ForgeAccessRefusalKind, 'authorization' | 'not_found'>;

/** A refusal the operator fixes, with their next step: the plugin's text, else forge's. */
function refused(
  error: ForgeError & { kind: PreReadRefusalKind },
  plugin?: DiscoveredPlugin,
  tokenEnvOverride?: string
): Extract<ForgeAccessCheck, { ok: false }> {
  return { ok: false, error, remedy: remedy(error.kind, plugin, tokenEnvOverride) };
}

/** Where a dispatch of an operation on a repository reads its credential from. */
export interface RepoCredentialSource {
  /**
   * The repository's own host, as the plugin is asked to reach it, such as `github.com` or
   * `github.com:443`. Where a credential is sent depends on this, not on the claim.
   */
  repository: string;
  /** The claim whose plugin serves the repository; it chooses the plugin and the names. */
  claim: string;
  plugin: DiscoveredPlugin;
  /** The variables the credential is read from, in the order dispatch tries them. */
  names: readonly string[];
}

/**
 * The plugin and credential variables a dispatch of an operation on `repo` selects, so a
 * caller that builds the credential environment fills exactly the names dispatch reads.
 * `undefined` when no plugin claims the repository.
 */
export function repoCredentialSource(
  repo: RepoRef,
  discovery: PluginDiscovery
): RepoCredentialSource | undefined {
  if (unboundClaim(discovery, repo)) return undefined;
  const repository = normalizeHost(repo.host);
  const claim = repoClaim(repo, repository);
  const plugin = discovery.byHost.get(claim);
  if (plugin === undefined) return undefined;
  return { repository, claim, plugin, names: credentialEnvNames(plugin, discovery, claim).names };
}

/** The operator's next step when `plugin` lacks an operation, as `checkForgeAccess` gives it. */
export function unsupportedOpRemedy(plugin: DiscoveredPlugin): string {
  return remedy('unsupported_op', plugin, undefined);
}

function remedy(
  kind: PreReadRefusalKind,
  plugin: DiscoveredPlugin | undefined,
  tokenEnvOverride: string | undefined
): string {
  if (kind === 'no_plugin_for_host' || plugin === undefined) {
    return "Install a forge plugin that claims this host with `archon plugin add <owner/repo[/path][@tag]>`, or map the host to an installed plugin under `forge.hosts` in Archon's config.";
  }
  const { metadata } = plugin;
  const own = metadata.remedies?.[kind];
  // The plugin's own text names the variables it declares, which a configured token_env replaces.
  if (kind === 'no_credential' && tokenEnvOverride) {
    // One of those variables: the plugin's text says when setting it is wrong, such as
    // `GH_TOKEN` beside GitHub App credentials.
    if (own && metadata.token_env.includes(tokenEnvOverride)) {
      return `Archon's config reads the credential of plugin ${metadata.name} only from ${tokenEnvOverride}. ${own}`;
    }
    return `Set ${tokenEnvOverride}, the token_env Archon's config names for plugin ${metadata.name}, in Archon's env file or the run's environment.`;
  }
  if (own) return own;
  return kind === 'unsupported_op'
    ? replacePluginStep(plugin)
    : `Supply the credential plugin ${metadata.name} reads${metadata.token_env.length > 0 ? ` (${metadata.token_env.join(', ')})` : ''} in Archon's env file or the run's environment.`;
}

/**
 * How the operator gets a plugin version that serves a missing operation. Forge reads
 * no receipts, so it cannot tell whether `archon plugin add` owns what runs; it names
 * what runs and leaves ownership to `archon plugin list`, which shows each forge
 * receipt's executable. A configured entry's args are not echoed: they may hold a secret.
 */
function replacePluginStep({ metadata, origin, command }: DiscoveredPlugin): string {
  const plugin = `plugin ${metadata.name} ${metadata.version}`;
  const owned =
    "if `archon plugin list` shows a forge receipt for it, run `archon plugin update <id>` with that receipt's id, or the repair command the list prints for it; otherwise replace it with a version that supports the operation.";
  switch (origin) {
    case 'scanned':
      return `Update ${command}, which runs ${plugin}: ${owned}`;
    case 'configured':
      return `Update the executable or script that the \`forge\` entry for ${plugin} in Archon's config runs: ${owned}`;
    case 'source':
      return `Update Archon: this source checkout runs ${plugin}, so a newer revision is where a version that supports the operation comes from.`;
  }
}

async function runOperation(
  request: ForgeRequest,
  plugin: DiscoveredPlugin,
  token: string | undefined,
  hosts: DispatchHosts,
  options: DispatchOptions
): Promise<ForgeResponse> {
  const outcome = await runPluginProcess(plugin, ['op', request.op], {
    env: options.env ?? process.env,
    forge: plugin.metadata.forge,
    stdin: JSON.stringify(request),
    token,
    remote: request.op === 'resolve' ? request.remote : null,
    readCacheDir: options.readCacheDir && join(options.readCacheDir, plugin.metadata.name),
    timeoutMs:
      options.timeoutMs ?? (request.op === 'pr.push' ? PR_PUSH_HOST_TIMEOUT_MS : undefined),
    maxOutputBytes: options.maxOutputBytes,
    signal: options.signal,
  });
  // Once the plugin process started, a lost result is a lost mutation outcome.
  const lost = outcome.launched ? 'outcome_unknown' : 'refused';
  const failure = processFailure(outcome);
  if (failure) return errorResponse(request, failure, lost);
  relayStderr(plugin.metadata.name, outcome.stderr);
  const response = pluginResponse(outcome.stdout);
  if (!response.ok) {
    return errorResponse(
      request,
      {
        kind: 'invalid_response',
        message: `forge plugin returned an invalid ${request.op} response: ${response.problem}`,
      },
      lost
    );
  }
  if (
    response.value.operationId !== request.operationId ||
    response.value.ok !== (outcome.exitCode === 0) ||
    !matchesForgeOperationResponse(request, response.value, plugin.metadata, hosts)
  ) {
    const field = mismatchedResultField(request, response.value);
    return errorResponse(
      request,
      {
        kind: 'invalid_response',
        message: `forge plugin returned an invalid response${field ? `: result field \`${field}\` does not answer the request` : ''}`,
      },
      lost
    );
  }
  return retainHostClaim(response.value, hosts);
}

function processFailure(outcome: PluginProcessResult): ForgeError | undefined {
  if (outcome.timedOut) return { kind: 'timeout', message: 'forge plugin timed out' };
  if (outcome.outputExceeded) {
    return { kind: 'process_failed', message: 'forge plugin output exceeded 16 MiB' };
  }
  if (outcome.spawnError || outcome.terminationError || ![0, 1].includes(outcome.exitCode ?? -1)) {
    return {
      kind: 'process_failed',
      message:
        outcome.spawnError ??
        outcome.terminationError ??
        `forge plugin exited ${String(outcome.exitCode)}: ${outcome.stderr.slice(0, 1000)}`,
      exitCode: outcome.exitCode,
    };
  }
  return undefined;
}

/**
 * Parse a plugin's stdout. A response that fails the schema names the failing schema paths and
 * issue codes, so a plugin built against an older result shape learns which field to change.
 * Never the received values: they are plugin output and may carry anything.
 */
function pluginResponse(
  stdout: string
): { ok: true; value: ForgeResponse } | { ok: false; problem: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout) as unknown;
  } catch {
    return { ok: false, problem: 'stdout is not JSON' };
  }
  const parsed = forgeResponseSchema.safeParse(raw);
  if (parsed.success) return { ok: true, value: parsed.data };
  const issues = parsed.error.issues;
  const shown = issues
    .slice(0, 5)
    .map(issue => `${issue.path.map(String).join('.') || '(root)'} ${issue.code}`);
  if (issues.length > shown.length) shown.push(`${String(issues.length - shown.length)} more`);
  return { ok: false, problem: shown.join('; ') };
}

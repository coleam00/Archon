import { access, readdir, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { delimiter, resolve } from 'node:path';
import { envPath } from '@archon/paths/env-path';
import type { ForgeError, PluginMetadata } from './operations';
import { pluginNameSchema } from '@archon/paths/plugin-command';
import { describePluginCheckFailure, type PluginCheckFailure } from '@archon/paths/plugin-process';
import { pluginMetadataSchema } from './operations';
import { isDefaultPortClaim, referenceClaim, type RepoRef } from './identity';
import {
  normalizeHost,
  parseForgePluginConfig,
  shownKey,
  type ForgeHostPlugin,
  type ForgePluginConfig,
} from './plugin-config';
import { runPluginProcess, type PluginArgv } from './plugin-process';
import { httpsDefaultPortRemoteHost, remoteHost, sshRemotePort } from './remote-url';

/**
 * What launches a plugin, which decides how the operator replaces it: `scanned` is an
 * executable file found in a plugin directory or on PATH, `configured` is a `forge`
 * entry in Archon's config, and `source` runs from this Archon checkout.
 */
export type PluginOrigin = 'scanned' | 'configured' | 'source';

export interface PluginCandidate extends PluginArgv {
  source: string;
  origin: PluginOrigin;
  expectedName: string;
}

/** A plugin the host runs from its own source tree instead of an installed executable. */
export interface SourcePlugin extends PluginArgv {
  name: string;
}

/** A candidate that answered; its name is the one in `metadata`, which matched the expected one. */
export interface DiscoveredPlugin extends Omit<PluginCandidate, 'expectedName'> {
  metadata: PluginMetadata;
}

export interface PluginDiscovery {
  plugins: readonly DiscoveredPlugin[];
  unavailable: readonly PluginDiscoveryError[];
  byHost: ReadonlyMap<string, DiscoveredPlugin>;
  remoteAliases: ReadonlyMap<string, string>;
  hostConfig: ReadonlyMap<string, Exclude<ForgeHostPlugin, string>>;
  pluginTokenEnv: ReadonlyMap<string, string>;
}

/** The hosts one dispatch reads: the identity a plugin's answer names, and the claim that selected it. */
export interface DispatchHosts {
  /** The repository host the plugin's answer must name, which a `resolve` retains. */
  repository: string;
  /** The claim whose plugin and credential serve the request. */
  selected: string;
  /**
   * The one other spelling of `repository` a resolver may answer with, where the remote writes
   * its scheme's default port: a released plugin may drop that port, or keep it. Absent where an
   * alias names the authority with its port, which has one canonical host.
   */
  normalized?: string;
}

/**
 * The binding one remote authority dispatches with, derived once from discovery.
 *
 * An exact host claim the plugin holds wins the plugin and the credential over an alias that
 * same plugin declares for the authority, so a claim the operator configured keeps the
 * credential they chose. The identity stays the alias's canonical host: that is what the
 * plugin's own parser answers with, so an exact claim never makes a resolve fail. An authority
 * no plugin claims and no alias names falls back to the bare host where the port is the default
 * of its scheme. An SSH remote then dispatches exactly as the one without the port. An HTTPS
 * authority keeps its port in the identity, and only its claim is the bare host's.
 */
export function remoteDispatchHosts(
  discovery: PluginDiscovery,
  remote: string,
  authority: string
): DispatchHosts {
  const claimed = discovery.byHost.has(authority);
  const ssh = sshRemotePort(remote);
  if (ssh?.isDefault && !claimed && !discovery.remoteAliases.has(authority)) {
    return { ...authorityHosts(discovery, ssh.host), normalized: authority };
  }
  const hosts = authorityHosts(discovery, authority);
  const bare = ssh?.isDefault ? ssh.host : httpsDefaultPortRemoteHost(remote);
  if (bare === undefined || discovery.remoteAliases.has(authority)) return hosts;
  return { ...hosts, selected: claimed ? authority : bare, normalized: bare };
}

/** The hosts `authority` names as it is written, by its alias and its own claim. */
function authorityHosts(discovery: PluginDiscovery, authority: string): DispatchHosts {
  const repository = discovery.remoteAliases.get(authority) ?? authority;
  return { repository, selected: discovery.byHost.has(authority) ? authority : repository };
}

/**
 * Why nobody can say whether a forge serves `claim`, or undefined when a plugin claims it or
 * every plugin answered: a plugin whose handshake failed may be the one that claims it.
 */
function unansweredClaim(discovery: PluginDiscovery, claim: string): ForgeError | undefined {
  if (discovery.unavailable.length === 0 || discovery.byHost.has(claim)) return undefined;
  return {
    kind: 'process_failed',
    message: `forge discovery could not resolve ${claim}: ${discovery.unavailable.map(error => error.message).join('; ')}`,
  };
}

/** {@link unansweredClaim} for the claim that serves `remote`; a remote on no forge host has none. */
export function unansweredRemote(
  discovery: PluginDiscovery,
  remote: string
): ForgeError | undefined {
  const host = remoteHost(remote);
  if (host === undefined) return undefined;
  return unansweredClaim(discovery, remoteDispatchHosts(discovery, remote, host).selected);
}

/**
 * Why no plugin was selected by `claim`, or undefined when no forge serves it: a plugin did not
 * answer, or the `remote` asked for writes an SSH port that no claim names, on a host a plugin
 * does serve. That port selects no plugin by itself, since two forges can share a host name and
 * the credential of one must not reach the other. The remote is not echoed: it can hold a
 * credential.
 */
export function unselectedClaim(
  discovery: PluginDiscovery,
  claim: string,
  remote: string | null
): ForgeError | undefined {
  const unanswered = unansweredClaim(discovery, claim);
  if (unanswered || remote === null) return unanswered;
  const ssh = sshRemotePort(remote);
  if (!ssh || ssh.isDefault) return undefined;
  const { host, port } = ssh;
  if (!discovery.byHost.has(host) && !discovery.remoteAliases.has(host)) return undefined;
  return {
    kind: 'no_plugin_for_host',
    message:
      `a forge plugin serves ${host}, but the SSH remote names port ${port}, which no plugin claims. ` +
      `If it is the same forge: 1. put the lines \`Host ${host}\` and \`Port ${port}\` in ~/.ssh/config; ` +
      '2. change the Git remote to the same address without the port; ' +
      '3. if the project is already registered, run ' +
      '`archon project move --project <id|name|key> --path <its checkout>`, which records the new address',
  };
}

/** The claim whose plugin serves `repo`, whose own host is `host`. */
export function repoClaim(repo: RepoRef, host: string): string {
  const claim = referenceClaim(repo);
  return claim === undefined ? host : normalizeHost(claim);
}

/**
 * The refusal for `repo` when no plugin binds its claim to the repository, or undefined when
 * the claim is the repository's own host, an alias a plugin declares for it, or the bare host
 * of its HTTPS authority on the default port — the only claims a `resolve` can write. A claim
 * that is none of these names a forge the reference never resolved through, so it must select
 * no plugin and no credential.
 */
export function unboundClaim(discovery: PluginDiscovery, repo: RepoRef): ForgeError | undefined {
  const repository = normalizeHost(repo.host);
  const claim = repoClaim(repo, repository);
  if (
    claim === repository ||
    discovery.remoteAliases.get(claim) === repository ||
    isDefaultPortClaim(repository, claim)
  ) {
    return undefined;
  }
  return {
    kind: 'invalid_request',
    message: `repository ${repo.host}/${repo.path} claims ${claim}, which no forge plugin binds to that repository; resolve the remote again`,
  };
}

/** A plugin whose metadata handshake failed, and how. */
export interface FailedPlugin {
  candidate: PluginCandidate;
  failure: PluginCheckFailure;
}

export class PluginDiscoveryError extends Error {
  /** The plugins that failed; empty when the failure belongs to no single plugin. */
  readonly failed: readonly FailedPlugin[];

  constructor(
    readonly kind: 'duplicate_host' | 'process_failed' | 'invalid_response',
    message: string,
    options: ErrorOptions & { failed?: readonly FailedPlugin[] } = {}
  ) {
    super(message, options);
    this.name = 'PluginDiscoveryError';
    this.failed = options.failed ?? [];
  }
}

/**
 * The error for one plugin that failed. `detail` is Archon's own text: what the plugin printed
 * can hold a credential and is never part of it.
 */
function pluginFailure(
  kind: 'process_failed' | 'invalid_response',
  candidate: PluginCandidate,
  failure: PluginCheckFailure,
  detail?: string,
  options?: ErrorOptions
): PluginDiscoveryError {
  return new PluginDiscoveryError(
    kind,
    `forge plugin ${candidate.expectedName} (${candidate.source}) ${describePluginCheckFailure(failure)}${detail === undefined ? '' : `: ${detail}`}`,
    { ...options, failed: [{ candidate, failure }] }
  );
}

/** One error that names every plugin in `errors`, which holds at least one. */
function joinedFailure(errors: readonly PluginDiscoveryError[]): PluginDiscoveryError {
  const [first] = errors;
  if (errors.length === 1) return first;
  return new PluginDiscoveryError(first.kind, errors.map(error => error.message).join('; '), {
    cause: first.cause,
    failed: errors.flatMap(error => error.failed),
  });
}

type CandidateInspection =
  | { kind: 'ready'; candidate: PluginCandidate }
  | {
      kind: 'unavailable';
      candidate: PluginCandidate;
      operation: 'stat' | 'access';
      error: unknown;
    };

function inspectionFailure({
  candidate,
  operation,
  error,
}: Extract<CandidateInspection, { kind: 'unavailable' }>): PluginDiscoveryError {
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return pluginFailure(
    'process_failed',
    candidate,
    { kind: 'did_not_start' },
    `${operation} failed for ${candidate.command}${code ? ` (${code})` : ''}: ${message}`,
    { cause: error }
  );
}

/**
 * What a directory entry is to discovery: the plugin an `archon-forge-<name>` executable
 * installs, an `archon-forge-` entry skipped and why, or any other file, which is not one.
 */
export type ScannedEntry =
  { kind: 'plugin'; name: string } | { kind: 'skipped'; reason: string } | { kind: 'other' };

export function executableName(
  entry: string,
  platform: NodeJS.Platform = process.platform
): ScannedEntry {
  const match = /^archon-forge-(.*?)(\.exe)?$/i.exec(entry);
  if (!match) return { kind: 'other' };
  if (platform === 'win32' && !match[2])
    return { kind: 'skipped', reason: 'a plugin on Windows is an executable ending in .exe' };
  // Lower ASCII only: toLowerCase maps some non-ASCII letters (the Kelvin sign) to ASCII.
  const name = match[1].replace(/[A-Z]/g, letter => letter.toLowerCase());
  const parsed = pluginNameSchema.safeParse(name);
  if (parsed.success) return { kind: 'plugin', name };
  return {
    kind: 'skipped',
    reason: `'${match[1]}' is not a plugin name: ${parsed.error.issues.map(issue => issue.message).join('; ')}`,
  };
}

async function scanDirectory(directory: string, source: string): Promise<CandidateInspection[]> {
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return [];
    const unreadable = code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM';
    // A PATH entry nobody chose as a plugin source may be a file or unreadable. It holds
    // no plugins, and one such entry must not fail every forge operation.
    if (unreadable && source !== 'plugin-dir') return [];
    // A plugin directory the operator configured is their choice: say which one cannot
    // be read rather than find no plugins in it.
    if (unreadable) {
      throw new PluginDiscoveryError(
        'process_failed',
        `forge plugin directory ${directory} cannot be read (${code})`,
        { cause: error }
      );
    }
    throw error;
  }
  const candidates: CandidateInspection[] = [];
  for (const entry of entries.sort()) {
    const candidate = await scannedCandidate(directory, source, entry);
    if (candidate) candidates.push(candidate);
  }
  return candidates;
}

async function scannedCandidate(
  directory: string,
  source: string,
  entry: string
): Promise<CandidateInspection | undefined> {
  const scanned = executableName(entry);
  if (scanned.kind === 'skipped')
    process.stderr.write(`Skipping forge plugin ${entry}: ${scanned.reason}\n`);
  if (scanned.kind !== 'plugin') return undefined;
  const { name } = scanned;
  const command = resolve(directory, entry);
  const candidate: PluginCandidate = {
    source: `${source}:${name}`,
    origin: 'scanned',
    command,
    args: [],
    expectedName: name,
  };
  let mode: number;
  try {
    const details = await stat(command);
    mode = details.mode;
    if (!details.isFile()) return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { kind: 'unavailable', candidate, operation: 'stat', error };
    }
    // Retain a broken link as an unavailable candidate, so selecting it
    // cannot silently turn into an unclaimed (no-forge) result.
    return { kind: 'ready', candidate };
  }
  if (process.platform !== 'win32') {
    try {
      await access(command, constants.X_OK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EACCES' || (mode & 0o111) !== 0) {
        return { kind: 'unavailable', candidate, operation: 'access', error };
      }
      process.stderr.write(`Skipping forge plugin ${entry}: file is not executable\n`);
      return undefined;
    }
  }
  return { kind: 'ready', candidate };
}

function configuredCandidates(
  config: ReturnType<typeof parseForgePluginConfig>
): PluginCandidate[] {
  const candidates: PluginCandidate[] = config.plugins.map(plugin => ({
    source: `config:${plugin.plugin}`,
    origin: 'configured',
    command: plugin.command,
    args: plugin.args,
    expectedName: plugin.plugin,
  }));
  for (const [host, value] of Object.entries(config.hosts)) {
    if (typeof value !== 'string' && value.command) {
      candidates.push({
        source: `config:${shownKey(host)}`,
        origin: 'configured',
        command: value.command,
        args: value.args,
        expectedName: value.plugin,
      });
    }
  }
  return candidates;
}

async function readMetadata(
  inspection: CandidateInspection,
  env: NodeJS.ProcessEnv,
  options: { timeoutMs?: number; maxOutputBytes?: number }
): Promise<PluginMetadata> {
  if (inspection.kind === 'unavailable') throw inspectionFailure(inspection);
  const { candidate } = inspection;
  const outcome = await runPluginProcess(candidate, ['metadata'], {
    env,
    timeoutMs: options.timeoutMs ?? 10_000,
    maxOutputBytes: options.maxOutputBytes,
  });
  const processFailed = (
    kind: 'did_not_start' | 'ended_early' | 'timed_out'
  ): PluginDiscoveryError => pluginFailure('process_failed', candidate, { kind });
  if (outcome.timedOut) throw processFailed('timed_out');
  if (outcome.outputExceeded)
    throw pluginFailure(
      'process_failed',
      candidate,
      { kind: 'invalid_answer' },
      'metadata is too long'
    );
  if (!outcome.launched) throw processFailed('did_not_start');
  if (outcome.spawnError || outcome.exitCode !== 0 || outcome.stdout.trim() === '')
    throw processFailed('ended_early');
  const invalidAnswer = (detail: string): PluginDiscoveryError =>
    pluginFailure('invalid_response', candidate, { kind: 'invalid_answer' }, detail);
  let raw: unknown;
  try {
    raw = JSON.parse(outcome.stdout) as unknown;
  } catch {
    throw invalidAnswer('metadata is not JSON');
  }
  const parsed = pluginMetadataSchema.safeParse(raw);
  if (!parsed.success || parsed.data.protocol !== 1)
    throw invalidAnswer('incompatible plugin metadata');
  if (parsed.data.name !== candidate.expectedName)
    throw invalidAnswer('metadata name does not match configuration');
  return parsed.data;
}

export async function discoverPlugins(
  options: {
    config?: ForgePluginConfig;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    maxOutputBytes?: number;
    /**
     * The installed plugins directory to scan, the one `archon plugin add` writes.
     * The host owns where that is (`hostForgeDiscovery` in `./host-plugins` passes
     * `getPluginsPath()`); discovery itself has no rule of its own for it.
     * Omitted, only configured plugins, `pluginDirs` and PATH are scanned.
     */
    pluginsDir?: string;
    /**
     * Plugins a source checkout runs from its own tree. Each one replaces every scanned
     * executable of the same name, so an installed copy older than the host never runs.
     * A release binary passes none.
     */
    sourcePlugins?: readonly SourcePlugin[];
  } = {}
): Promise<PluginDiscovery> {
  const config = parseForgePluginConfig(options.config ?? {});
  const env = options.env ?? process.env;
  const candidates = await discoverCandidates(config, env, options);
  const { plugins, unavailable } = await discoverCandidateMetadata(
    candidates,
    config,
    env,
    options
  );
  const { byHost, remoteAliases, hostConfig } = bindPluginHosts(plugins, config);
  const pluginTokenEnv = new Map(
    config.plugins.flatMap(plugin =>
      plugin.token_env ? ([[plugin.plugin, plugin.token_env]] as const) : []
    )
  );
  return { plugins, unavailable, byHost, remoteAliases, hostConfig, pluginTokenEnv };
}

type DiscoveryOptions = NonNullable<Parameters<typeof discoverPlugins>[0]>;
type ParsedPluginConfig = ReturnType<typeof parseForgePluginConfig>;

async function discoverCandidates(
  config: ParsedPluginConfig,
  env: NodeJS.ProcessEnv,
  options: DiscoveryOptions
): Promise<CandidateInspection[]> {
  const dirs = [
    ...(options.pluginsDir !== undefined ? [options.pluginsDir] : []),
    ...config.pluginDirs,
    ...(config.scanPath ? (envPath(env) ?? '').split(delimiter).filter(Boolean) : []),
  ];
  const configuredDirs = new Set(config.pluginDirs.map(dir => resolve(dir)));
  const scanned = (
    await Promise.all(
      [...new Set(dirs.map(dir => resolve(dir)))].map(dir =>
        scanDirectory(dir, configuredDirs.has(dir) ? 'plugin-dir' : 'discovery')
      )
    )
  ).flat();
  const configured: CandidateInspection[] = configuredCandidates(config).map(candidate => ({
    kind: 'ready',
    candidate,
  }));
  return mergeCandidates([...configured, ...withSourcePlugins(options, configured, scanned)]);
}

function withSourcePlugins(
  options: DiscoveryOptions,
  configured: readonly CandidateInspection[],
  scanned: readonly CandidateInspection[]
): CandidateInspection[] {
  // A plugin the operator configured by name is their explicit choice of executable, so
  // it runs instead of the source plugin. A scanned one was only found by its file name.
  const configuredNames = new Set(configured.map(({ candidate }) => candidate.expectedName));
  const source = (options.sourcePlugins ?? []).filter(plugin => !configuredNames.has(plugin.name));
  const sourceNames = new Set(source.map(plugin => plugin.name));
  const kept = scanned.filter(({ candidate }) => {
    if (!sourceNames.has(candidate.expectedName)) return true;
    process.stderr.write(
      `Skipping forge plugin ${candidate.command}: this checkout runs ${candidate.expectedName} from source\n`
    );
    return false;
  });
  return [
    ...source.map(
      (plugin): CandidateInspection => ({
        kind: 'ready',
        candidate: {
          source: `source:${plugin.name}`,
          origin: 'source',
          command: plugin.command,
          args: plugin.args,
          expectedName: plugin.name,
        },
      })
    ),
    ...kept,
  ];
}

function mergeCandidates(inspections: readonly CandidateInspection[]): CandidateInspection[] {
  const unique = new Map<string, CandidateInspection>();
  for (const inspection of inspections) {
    const { candidate } = inspection;
    const key = JSON.stringify([candidate.command, candidate.args]);
    const existing = unique.get(key);
    if (!existing) unique.set(key, inspection);
    else if (inspection.kind === 'unavailable') {
      unique.set(key, { ...inspection, candidate: existing.candidate });
    }
  }
  return [...unique.values()];
}

async function discoverCandidateMetadata(
  candidates: readonly CandidateInspection[],
  config: ParsedPluginConfig,
  env: NodeJS.ProcessEnv,
  options: DiscoveryOptions
): Promise<Pick<PluginDiscovery, 'plugins' | 'unavailable'>> {
  const plugins: DiscoveredPlugin[] = [];
  const names = new Set<string>();
  const unavailable: PluginDiscoveryError[] = [];
  const unavailableNames = new Set<string>();
  const selectedNames = new Set(
    Object.values(config.hosts).map(value => (typeof value === 'string' ? value : value.plugin))
  );
  const fatal: PluginDiscoveryError[] = [];
  // All at once, so plugins that hang cost one time limit together and not one each.
  const answers = await Promise.allSettled(
    candidates.map(inspection => readMetadata(inspection, env, options))
  );
  for (const [index, answer] of answers.entries()) {
    const { candidate } = candidates[index];
    if (answer.status === 'fulfilled') {
      plugins.push({ ...candidate, metadata: answer.value });
      continue;
    }
    const error: unknown = answer.reason;
    if (!(error instanceof PluginDiscoveryError)) throw error;
    // A plugin the operator or this checkout named fails discovery when its handshake
    // fails; only an opportunistically scanned file is skipped.
    if (candidate.origin !== 'scanned' || selectedNames.has(candidate.expectedName)) {
      fatal.push(error);
      continue;
    }
    unavailable.push(error);
    unavailableNames.add(candidate.expectedName);
    process.stderr.write(`Skipping forge plugin ${candidate.command}: ${error.message}\n`);
  }
  if (fatal.length > 0) throw joinedFailure(fatal);

  for (const { metadata } of plugins) {
    if (names.has(metadata.name)) {
      throw new PluginDiscoveryError(
        'duplicate_host',
        `duplicate forge plugin name: ${metadata.name}`
      );
    }
    names.add(metadata.name);
  }

  const failedDuplicate = [...unavailableNames].find(name => names.has(name));
  if (failedDuplicate !== undefined)
    throw new PluginDiscoveryError(
      'duplicate_host',
      `forge plugin ${failedDuplicate} has both available and failed candidates`
    );
  return { plugins, unavailable };
}

function bindPluginHosts(
  plugins: readonly DiscoveredPlugin[],
  config: ParsedPluginConfig
): Pick<PluginDiscovery, 'byHost' | 'remoteAliases' | 'hostConfig'> {
  const byName = new Map(plugins.map(plugin => [plugin.metadata.name, plugin]));
  const byHost = new Map<string, DiscoveredPlugin>();
  const claim = (host: string, plugin: DiscoveredPlugin): void => {
    const normalized = normalizeHost(host);
    const existing = byHost.get(normalized);
    if (existing && existing !== plugin)
      throw new PluginDiscoveryError(
        'duplicate_host',
        `duplicate forge plugin claim for ${shownKey(normalized)}`
      );
    byHost.set(normalized, plugin);
  };
  for (const plugin of plugins) for (const host of plugin.metadata.hosts) claim(host, plugin);

  const hostConfig = new Map<string, Exclude<ForgeHostPlugin, string>>();
  for (const [host, raw] of Object.entries(config.hosts)) {
    const value = typeof raw === 'string' ? { plugin: raw, args: [] } : raw;
    const plugin = byName.get(value.plugin);
    if (!plugin)
      throw new PluginDiscoveryError(
        'process_failed',
        `configured forge plugin ${value.plugin} was not discovered`
      );
    claim(host, plugin);
    hostConfig.set(normalizeHost(host), value);
  }
  return { byHost, remoteAliases: bindRemoteAliases(plugins, byHost), hostConfig };
}

/**
 * Every plugin's declared remote aliases, alias host to canonical host. Aliases do not
 * chain: a canonical host that is itself an alias key would give one repository two
 * identities, so discovery refuses it once every alias is bound, whichever order they
 * were declared in.
 */
function bindRemoteAliases(
  plugins: readonly DiscoveredPlugin[],
  byHost: ReadonlyMap<string, DiscoveredPlugin>
): Map<string, string> {
  const remoteAliases = new Map<string, string>();
  const bind = (plugin: DiscoveredPlugin, aliasHost: string, canonicalHost: string): void => {
    const alias = normalizeHost(aliasHost);
    const canonical = normalizeHost(canonicalHost);
    const existing = remoteAliases.get(alias);
    const owner = byHost.get(alias) ?? byHost.get(existing ?? '');
    if ((owner && owner !== plugin) || (existing !== undefined && existing !== canonical)) {
      throw new PluginDiscoveryError('duplicate_host', `duplicate forge plugin claim for ${alias}`);
    }
    if (byHost.get(canonical) !== plugin) {
      throw new PluginDiscoveryError(
        'invalid_response',
        `plugin ${plugin.metadata.name} remote alias ${alias} targets an unserved host ${canonical}`
      );
    }
    remoteAliases.set(alias, canonical);
  };
  for (const plugin of plugins) {
    for (const [aliasHost, canonicalHost] of Object.entries(plugin.metadata.remoteAliases ?? {})) {
      bind(plugin, aliasHost, canonicalHost);
    }
  }
  for (const [alias, canonical] of remoteAliases) {
    if (remoteAliases.has(canonical)) {
      throw new PluginDiscoveryError(
        'invalid_response',
        `forge plugin remote alias ${alias} targets alias ${canonical}; aliases do not chain`
      );
    }
  }
  return remoteAliases;
}

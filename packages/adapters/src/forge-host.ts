/**
 * A host's reach into the forge seam: where it finds forge plugins and config, the reads the
 * console needs (whether a change merged, what an issue is), and what an ordered URL names, for
 * the server and the CLI. Plugins are found through `hostForgeDiscovery`.
 */
import { readForgeBlock } from '@archon/core/config/config-file';
import type { RemoteAliasSource } from '@archon/core/services/remote-aliases';
import { randomUUID } from 'node:crypto';
import { discoverPlugins, unansweredRemote, type PluginDiscovery } from '@archon/forge/discovery';
import { dispatchForge } from '@archon/forge/dispatch';
import { discoveryOnce, hostForgeDiscovery } from '@archon/forge/host-plugins';
import {
  type ForgeRequest,
  type ForgeResponse,
  forgeOperationAuditSchema,
  forgePrRecordSchema,
} from '@archon/forge/operations';
import { normalizeHost } from '@archon/forge/plugin-config';
import type { PrRef } from '@archon/forge';
import type { ResolvedSubject } from '@archon/workflows/schemas/order-entry';

/**
 * The pull request a forge audit row recorded for `url`: the latest successful operation
 * whose result carries that pull request's record. The forge said which PR the URL is,
 * so nothing here parses the URL.
 */
export function prRefFromAudits(url: string, audits: readonly unknown[]): PrRef | null {
  for (const row of [...audits].reverse()) {
    const audit = forgeOperationAuditSchema.safeParse(row);
    if (!audit.success || !audit.data.result.ok) continue;
    const value: unknown = audit.data.result.result.value;
    if (typeof value !== 'object' || value === null || !('pr' in value)) continue;
    const pr = forgePrRecordSchema.safeParse(value.pr);
    if (pr.success && pr.data.url === url) return { repo: pr.data.repo, number: pr.data.number };
  }
  return null;
}

/**
 * Which change to ask about: the change at a URL, with the forge audit rows of the run that
 * recorded it, or the pull request on the item's run branches, for a run that named no URL.
 * Either is looked up only in the repository the project's git `remote` resolves to (null when
 * the project has none): a URL of another repository is refused before the forge is asked
 * about the change, so a caller cannot read a pull request outside the project.
 */
export type ChangeLookup =
  | { kind: 'url'; url: string; audits: readonly unknown[]; remote: string | null }
  | { kind: 'branch'; remote: string | null };

export interface ChangeMergeState {
  /** The pull request's URL as the forge returned it; null when it could not say. */
  url: string | null;
  merged: boolean | 'unknown';
  mergedAt: string | null;
  /** The pull request's number when the forge named it; null when it could not. */
  number: number | null;
  /** Why the state is unknown; absent when the forge answered. */
  reason?: string;
}

type PrView = NonNullable<
  Extract<Extract<ForgeResponse, { ok: true }>['result'], { op: 'pr.view' }>['value']
>;
type Ask = (request: ForgeRequest) => Promise<ForgeResponse>;
/** A pull request the forge showed, or why it could not be found. */
type Found = { view: PrView } | { reason: string };

const unknown = (reason: string): ChangeMergeState => ({
  url: null,
  merged: 'unknown',
  mergedAt: null,
  number: null,
  reason,
});
const failed = (response: Extract<ForgeResponse, { ok: false }>): string =>
  `${response.error.kind}: ${response.error.message}`;

/** The pull request `ref` names, by number. */
async function viewByNumber(ask: Ask, ref: PrRef): Promise<Found> {
  const response = await ask({
    op: 'pr.view',
    operationId: randomUUID(),
    selector: { kind: 'number', ref },
  });
  if (!response.ok) return { reason: failed(response) };
  if (response.result.op !== 'pr.view' || response.result.value === null)
    return { reason: 'the forge found no such pull request' };
  return { view: response.result.value };
}

type Resolved = Extract<
  Extract<Extract<ForgeResponse, { ok: true }>['result'], { op: 'resolve' }>['value'],
  { kind: 'resolved' }
>;

/**
 * What the forge resolves `remote` to: with `web`, a change's web URL, which also names the
 * pull request or issue it is; otherwise the project's git remote, the repository alone.
 */
async function resolve(
  ask: Ask,
  remote: string,
  web: boolean
): Promise<{ resolved: Resolved } | { reason: string }> {
  const response = await ask({
    op: 'resolve',
    operationId: randomUUID(),
    remote,
    ...(web ? { web: true as const } : {}),
  });
  if (!response.ok) return { reason: failed(response) };
  if (response.result.op !== 'resolve' || response.result.value.kind !== 'resolved')
    return {
      reason: web
        ? 'no forge plugin reads this URL as an issue or pull request'
        : "no forge plugin resolves the project's remote",
    };
  return { resolved: response.result.value };
}

/** The repository the project's git `remote` resolves to. */
async function repoOfRemote(
  ask: Ask,
  remote: string | null
): Promise<{ repo: PrRef['repo'] } | { reason: string }> {
  if (remote === null) return { reason: 'the project has no remote to scope the change to' };
  const found = await resolve(ask, remote, false);
  return 'reason' in found ? found : { repo: found.resolved.repo };
}

/**
 * The first pull request opened from one of `branches` (the item's runs' recorded branches,
 * newest first) in `repo`, in any state. A branch with no pull request is passed over, and a
 * forge failure ends the search as unknown rather than as not found.
 */
async function viewByBranch(
  ask: Ask,
  repo: PrRef['repo'],
  branches: readonly string[]
): Promise<Found> {
  for (const head of branches) {
    const response = await ask({
      op: 'pr.view',
      operationId: randomUUID(),
      selector: { kind: 'head', repo, headRepo: repo, head, state: 'any' },
    });
    if (!response.ok) return { reason: failed(response) };
    if (response.result.op !== 'pr.view') return { reason: 'the forge answered another operation' };
    if (response.result.value !== null) return { view: response.result.value };
  }
  return { reason: "no pull request was opened from the item's run branches" };
}

/**
 * Whether two repositories are the same, compared as a forge registers them: host and path
 * case-insensitively, as `@archon/forge`'s own response matching does.
 */
function sameRepo(left: PrRef['repo'], right: PrRef['repo']): boolean {
  return (
    normalizeHost(left.host) === normalizeHost(right.host) &&
    left.path.toLowerCase() === right.path.toLowerCase()
  );
}

/** The pull request a change URL names: its run's audit record, else what the forge resolves it to. */
async function refOfUrl(
  ask: Ask,
  url: string,
  audits: readonly unknown[]
): Promise<PrRef | { reason: string }> {
  const ref = prRefFromAudits(url, audits);
  if (ref !== null) return ref;
  const found = await resolve(ask, url, true);
  if ('reason' in found) return found;
  const { repo, subject } = found.resolved;
  // The host refuses a resolved `web` answer without a subject, so none means a forge
  // that broke its contract; it is reported rather than guessed around.
  if (subject === undefined) return { reason: 'the forge did not say what this URL names' };
  if (subject.kind !== 'pr') return { reason: 'the URL names an issue, not a pull request' };
  return { repo, number: subject.number };
}

/**
 * The pull request a lookup names, through the forge, in the project's repository only. A URL
 * is asked by number: the one its run's audit rows recorded, else the one the forge resolves
 * the URL to, so a URL needs no branch (#286). Its repository is compared with the one the
 * project's remote resolves to before any `pr.view`; `resolve` runs without a credential, so a
 * refused URL costs the operator's credential nothing. A branch lookup takes the first pull
 * request on the item's run branches in the project's repository.
 */
async function findChange(
  ask: Ask,
  lookup: ChangeLookup,
  branches: () => Promise<readonly string[]>
): Promise<Found> {
  if (lookup.kind === 'url') {
    const project = await repoOfRemote(ask, lookup.remote);
    if ('reason' in project) return project;
    const ref = await refOfUrl(ask, lookup.url, lookup.audits);
    if ('reason' in ref) return ref;
    if (!sameRepo(ref.repo, project.repo))
      return { reason: `the change at ${lookup.url} is not in this project's repository` };
    return viewByNumber(ask, ref);
  }
  const heads = await branches();
  if (heads.length === 0) return { reason: 'no run branch names this change' };
  const repo = await repoOfRemote(ask, lookup.remote);
  if ('reason' in repo) return repo;
  return viewByBranch(ask, repo.repo, heads);
}

/** The plugins one lookup dispatches through. */
type Discovery = () => Promise<PluginDiscovery>;

/** How a read reaches the forge: its plugins (`forgePluginsOnce`) and the environment. */
export interface ForgeHostOptions {
  plugins: Discovery;
  env: NodeJS.ProcessEnv;
  dispatch?: typeof dispatchForge;
}

/** The dispatch a read asks the forge through. */
function asker(options: ForgeHostOptions): Ask {
  return async request =>
    (
      await (options.dispatch ?? dispatchForge)(request, {
        discovery: await options.plugins(),
        env: options.env,
        credentialEnv: options.env,
      })
    ).response;
}

/**
 * The forge plugins under `env`'s Archon home, discovered once for the process and shared
 * by every lookup, since a discovery runs each plugin's metadata handshake: discovering per
 * lookup stalled a cold server's first read for seconds (#137). Concurrent callers share the
 * one in flight. A discovery that failed, or left a plugin unavailable, is not kept once it settles,
 * so the next lookup discovers again rather than answering `unknown` until a restart. A plugin
 * added, updated or removed after that is seen by a running server only once it restarts, in
 * what the console shows and in which project a remote belongs to alike. Runs and the CLI
 * discover for themselves.
 */
export function forgePluginsOnce(
  env: NodeJS.ProcessEnv,
  discover: typeof discoverPlugins = discoverPlugins
): Discovery {
  return discoveryOnce(
    () => hostForgeDiscovery(env, { readConfig: readForgeBlock }).then(discover),
    found => found.unavailable.length === 0
  );
}

/**
 * The remote aliases the plugins declare, as core compares remotes by them
 * (`setRemoteAliasSource`). Throws when the plugins cannot be discovered, and, as dispatch
 * does, when none that answered serves `remote` and one did not answer.
 */
export function pluginRemoteAliases(plugins: Discovery): RemoteAliasSource {
  return async remote => {
    const discovery = await plugins();
    const unanswered = remote === null ? undefined : unansweredRemote(discovery, remote);
    if (unanswered) throw new Error(unanswered.message);
    return Object.fromEntries(discovery.remoteAliases);
  };
}

/**
 * Which pull request a change is and whether it merged, asked of its forge with `pr.view`.
 * A URL lookup asks by number: the pull request one of the recording run's forge audit rows
 * names, or, when none does (an earlier run opened it), the one the forge resolves the URL
 * to; a pull request outside the project remote's repository is `unknown`, never viewed. A
 * branch lookup (the run named no URL) takes the first pull request on the item's runs'
 * recorded branches (`branches`, newest first, read only for it) in the project remote's
 * repository, whatever its URL. Plugins come from `plugins` (`forgePluginsOnce`).
 * Never throws: a failure, a failed discovery included, is `unknown` with its reason.
 * Nothing is audited, as nothing here belongs to a run.
 */
export async function changeMergeState(
  lookup: ChangeLookup,
  branches: () => Promise<readonly string[]>,
  options: ForgeHostOptions
): Promise<ChangeMergeState> {
  try {
    const ask = asker(options);
    const found = await findChange(ask, lookup, branches);
    if ('reason' in found) return unknown(found.reason);
    const { pr, timestamps } = found.view;
    return pr.state === 'merged'
      ? { url: pr.url, merged: true, mergedAt: timestamps?.merged_at ?? null, number: pr.number }
      : { url: pr.url, merged: false, mergedAt: null, number: pr.number };
  } catch (error) {
    return unknown((error as Error).message);
  }
}

/**
 * The issue or pull request `url` names, as a forge plugin reads its web URL, without a
 * credential and without asking the forge whether it exists. Never throws: a failure, a failed
 * plugin search included, is its reason.
 */
export async function resolveSubjectUrl(
  url: string,
  options: ForgeHostOptions
): Promise<ResolvedSubject | { reason: string }> {
  try {
    const found = await resolve(asker(options), url, true);
    if ('reason' in found) return found;
    const { repo, subject } = found.resolved;
    if (subject === undefined) return { reason: 'the forge did not say what this URL names' };
    return { repo, subject: { ...subject, url } };
  } catch (error) {
    return { reason: (error as Error).message };
  }
}

/** An issue as the forge shows it, or why it could not say. */
export type WorkItemAnswer =
  | { number: number; title: string; state: 'open' | 'closed'; url: string }
  | { number: number; unknown: string };

/**
 * Issue `number` in the repository the project's git `remote` resolves to, asked of its forge
 * with `workitem.view`. Never throws: a failure, a failed plugin search included, is
 * `unknown` with its reason. Nothing is audited, as nothing here belongs to a run.
 */
export async function viewWorkItem(
  number: number,
  remote: string | null,
  options: ForgeHostOptions
): Promise<WorkItemAnswer> {
  try {
    const ask = asker(options);
    const repo = await repoOfRemote(ask, remote);
    if ('reason' in repo) return { number, unknown: repo.reason };
    const response = await ask({
      op: 'workitem.view',
      operationId: randomUUID(),
      ref: { repo: repo.repo, number },
    });
    if (!response.ok) return { number, unknown: failed(response) };
    if (response.result.op !== 'workitem.view')
      return { number, unknown: 'the forge answered another operation' };
    const { title, state, url } = response.result.value;
    return { number, title, state, url };
  } catch (error) {
    return { number, unknown: (error as Error).message };
  }
}

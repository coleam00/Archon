/**
 * How a host, which has no run, reads a pull request by its URL, or those of a branch and its
 * commits: through its forge plugins, with the credential of the project the read is for
 * (`projectCredentialEnv` with no user): its GitHub App when there is one, else the login the
 * process has. The server, `workflow wake` and worktree cleanup read through here with their
 * host's login, never a person's token; `archon hold set` reads once with the login of whoever
 * calls it.
 */
import { randomUUID } from 'node:crypto';
import { remoteHost, remoteWithoutCredentials, sameRepo, type RepoRef } from '@archon/forge';
import {
  repoCredentialSource,
  unsupportedOpRemedy,
  type ForgeDispatchResult,
  type RepoCredentialSource,
} from '@archon/forge/dispatch';
import type { DiscoveredPlugin, PluginDiscovery } from '@archon/forge/discovery';
import {
  PR_VIEW_ANY_HEAD_REPO,
  PR_VIEW_ANY_STATE,
  type ForgeError,
  type ForgePrRecord,
} from '@archon/forge/operations';
import { GITHUB_COM_HOST } from '@archon/git';
import { parseGitRemote } from '@archon/paths/git-remote';
import {
  readPullRequestState,
  viewPullRequestOfHead,
  type AskForge,
  type BranchPullRequestQuery,
  type BranchPullRequests,
  type Failed,
  type ForgeAsk,
  type ReadBranchPullRequests,
  type ReadPullRequest,
} from '@archon/workflows/pull-request-read';
import type { WorkflowGithubDeps } from '@archon/workflows/run-credential-env';
import { githubHostOfRemote } from './forge/github/api';
import {
  discoveryError,
  hostForgeAccess,
  projectCredentialEnv,
  publicError,
  type ProjectCredentialEnv,
  type ProjectForgeAccess,
} from '@archon/core/services/project-forge-access';

/** A pass waits for each read, so one is stopped well before a plugin's own limit. */
const READ_TIMEOUT_MS = 30_000;

/** The id `archon plugin add` and `update` take for Archon's own GitHub forge plugin. */
const GITHUB_FORGE_PLUGIN = 'coleam00/Archon/plugins/forge-github';

/** How a read reaches the forge; `credentialEnv` is made only when a read needs it. */
export type PullRequestAccess = Pick<ProjectForgeAccess, 'discover' | 'dispatch'> & {
  credentialEnv: () => Promise<ProjectCredentialEnv>;
  /** Where `GITHUB_URL` is read. */
  env: NodeJS.ProcessEnv;
};

/** A failure as it is stored and shown: nothing a plugin printed, and what repairs it. */
function shown(error: ForgeError, remedy?: string): Failed {
  const { kind, message } = publicError(error);
  return {
    failure: { kind, message: remedy === undefined ? message : `${message}. ${remedy}` },
  };
}

/**
 * Which error was thrown, from its typed fields alone: its message may carry an account or a
 * token.
 */
function errorLabel(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const { code, status } = error as { code?: unknown; status?: unknown };
  const detail = [code, status].find(
    value => typeof value === 'string' || typeof value === 'number'
  );
  return detail === undefined ? error.name : `${error.name} ${String(detail)}`;
}

/** Runs reads as a project over one plugin search; whatever a read throws is its failure. */
function onePass(access: PullRequestAccess) {
  let found: Promise<PluginDiscovery> | undefined;
  return async <T>(
    codebaseId: string,
    read: (ask: AskAsProject, discovery: PluginDiscovery) => Promise<T>
  ): Promise<T | Failed> => {
    let discovery: PluginDiscovery;
    try {
      discovery = await (found ??= access.discover());
    } catch (error) {
      const { kind, message } = discoveryError(error);
      return shown(
        { kind, message: `${message} (${errorLabel(error)})` },
        'Run `archon --verbose doctor` to see the cause'
      );
    }
    try {
      return await read(asProject(access, discovery, codebaseId), discovery);
    } catch (error) {
      return shown({
        kind: 'process_failed',
        message: `The read failed before the forge answered (${errorLabel(error)})`,
      });
    }
  };
}

/**
 * Opens a set of reads that share one plugin search: a host opens one per pass, so a plugin or
 * config that was repaired is used on the next pass without a restart.
 */
export function openPullRequestReads(access: PullRequestAccess): () => ReadPullRequest {
  return () => {
    const pass = onePass(access);
    return (url, codebaseId) => pass(codebaseId, ask => readPullRequestState(ask, url));
  };
}

/** `openPullRequestReads` for the pull requests of a branch: one opened set per pass. */
export function openBranchPullRequestReads(
  access: PullRequestAccess
): () => ReadBranchPullRequests {
  return () => {
    const pass = onePass(access);
    return async query =>
      // No plugin can serve a remote without a host, such as a local path, so a broken plugin
      // says nothing about it.
      remoteHost(query.remote) === undefined
        ? { state: 'no_forge' }
        : pass(query.codebaseId, (ask, discovery) =>
            readBranchPullRequests(ask, discovery, access.env, query)
          );
  };
}

/** The repository `remote` names and the plugin that serves it, or why there is none to ask. */
async function repositoryOfRemote(
  ask: AskAsProject,
  discovery: PluginDiscovery,
  env: NodeJS.ProcessEnv,
  remote: string
): Promise<{ repo: RepoRef; plugin: DiscoveredPlugin } | { state: 'no_forge' } | Failed> {
  // A clone URL can hold a token, which no plugin reads a remote with.
  const resolved = await ask({ op: 'resolve', remote: remoteWithoutCredentials(remote) });
  if ('failure' in resolved) return resolved;
  const { result, plugin } = resolved;
  if (result.op === 'resolve' && result.value.kind === 'resolved') {
    const { repo } = result.value;
    const source = repoCredentialSource(repo, discovery);
    return source ? { repo, plugin: source.plugin } : unclaimed(repo);
  }
  // Only an answer that no plugin gave means a plain Git server, unless the host is GitHub's. A
  // plugin that claims the host and does not read the remote leaves the pull requests unknown.
  if (plugin === null) return unservedGithub(remote, discovery, env) ?? { state: 'no_forge' };
  return shown({
    kind: 'invalid_response',
    message: `forge plugin ${plugin.name} claims the remote's host but does not read the remote as a repository`,
  });
}

/** Why a remote on a GitHub host has no plugin, or undefined for a remote on another host. */
function unservedGithub(
  remote: string,
  discovery: PluginDiscovery,
  env: NodeJS.ProcessEnv
): Failed | undefined {
  const github = githubHostOfRemote(remote, env);
  if (github === undefined) return undefined;
  const host = remoteHost(remote) ?? github;
  const plugin = discovery.plugins.find(({ metadata }) => metadata.forge === 'github');
  const parsed = parseGitRemote(remote);
  // An SSH port is not the port the forge answers on, and github.com has one address, so a
  // mapped host would not reach the API.
  const unmappable =
    github === GITHUB_COM_HOST.host
      ? host !== github
      : parsed.kind === 'git' && parsed.remote.form === 'ssh' && parsed.remote.port !== undefined;
  let remedy: string;
  if (!plugin) remedy = `Install the GitHub plugin: \`archon plugin add ${GITHUB_FORGE_PLUGIN}\``;
  else if (unmappable)
    remedy = `Use an HTTPS remote on ${github}, or an SSH remote on it without a port`;
  else
    remedy = `Map ${host} to the plugin ${plugin.metadata.name} under \`forge.hosts\` in Archon's config`;
  return shown({ kind: 'no_plugin_for_host', message: `no forge plugin claims ${host}` }, remedy);
}

function unclaimed(repo: RepoRef): Failed {
  return shown({ kind: 'no_plugin_for_host', message: `no forge plugin claims ${repo.host}` });
}

/** How the operator gets a version of `plugin` that serves an operation this one lacks. */
function updateStep(plugin: DiscoveredPlugin): string {
  return plugin.origin === 'scanned' && plugin.metadata.forge === 'github'
    ? `Update it: \`archon plugin update ${GITHUB_FORGE_PLUGIN}\``
    : unsupportedOpRemedy(plugin);
}

/**
 * Open ones first: by the branch, then by each commit, which finds one opened from another
 * branch. The branch is asked for its open one without `state: "any"`, whose answer is the
 * newest, so a closed one would hide an older open one. A plugin that cannot list a commit's
 * pull requests gives no ended ones either: the branch name alone does not find every open one,
 * so nothing but Git may prove its work merged.
 */
async function readBranchPullRequests(
  ask: AskAsProject,
  discovery: PluginDiscovery,
  env: NodeJS.ProcessEnv,
  { remote, branch, commits }: BranchPullRequestQuery
): Promise<BranchPullRequests> {
  const found = await repositoryOfRemote(ask, discovery, env, remote);
  if (!('repo' in found)) return found;
  const { repo, plugin } = found;
  const { name, version, capabilities } = plugin.metadata;
  const anyHeadRepo = capabilities.includes(PR_VIEW_ANY_HEAD_REPO);
  const open = await viewPullRequestOfHead(ask, repo, branch, { anyHeadRepo });
  if ('failure' in open) return open;
  if (open.view) return { state: 'open', url: open.view.pr.url };
  // Read from what the plugin declares. An `unsupported_op` answer could also come from one that
  // declares the read and fails it, and that must stay a failure.
  if (!capabilities.includes('pr.of-commit'))
    return {
      state: 'none_open',
      ended: [],
      commits: {
        kind: 'unsupported',
        reason: `forge plugin ${name} ${version} cannot say which pull requests contain a commit, so a merge that Git does not show is not seen. ${updateStep(plugin)}`,
      },
    };

  const listed = await pullRequestsOfCommits(ask, repo, commits);
  if ('failure' in listed) return listed;
  const records = [...listed.records];
  // Not every forge lists a pull request that was closed unmerged under its commits.
  if (capabilities.includes(PR_VIEW_ANY_STATE)) {
    const newest = await viewPullRequestOfHead(ask, repo, branch, { state: 'any', anyHeadRepo });
    if ('failure' in newest) return newest;
    if (newest.view) records.push(newest.view.pr);
  }
  // In any repository of the fork network, the review of an open one may still need the checkout.
  const stillOpen = records.find(({ state }) => state === 'open');
  if (stillOpen) return { state: 'open', url: stillOpen.url };
  return {
    state: 'none_open',
    // A merge into another repository does not say that the work reached this one.
    ended: records.flatMap(({ state, repo: base, head_revision: headSha }) =>
      state !== 'open' && headSha !== null && sameRepo(base, repo) ? [{ state, headSha }] : []
    ),
    commits: { kind: 'answered', unknown: listed.unknown },
  };
}

/** The pull requests that contain any of `commits`; `unknown` when the forge lacks one of them. */
async function pullRequestsOfCommits(
  ask: AskAsProject,
  repo: RepoRef,
  commits: readonly string[]
): Promise<{ records: ForgePrRecord[]; unknown: boolean } | Failed> {
  const records: ForgePrRecord[] = [];
  let unknown = false;
  for (const commit of commits) {
    const answer = await ask({ op: 'pr.of-commit', repo, commit });
    if ('failure' in answer) return answer;
    if (answer.result.op !== 'pr.of-commit')
      return shown({ kind: 'invalid_response', message: 'the forge did not answer pr.of-commit' });
    const { value } = answer.result;
    if (value.kind === 'unknown_commit') unknown = true;
    else records.push(...value.pull_requests);
  }
  return { records, unknown };
}

/**
 * A host's own plugins, for `openPullRequestReads` and `openBranchPullRequestReads`. `env`
 * finds the plugins and their config; the credential is read from `credentialEnv`.
 */
function hostAccess(
  deps: () => WorkflowGithubDeps | Promise<WorkflowGithubDeps>,
  env: NodeJS.ProcessEnv = process.env,
  credentialEnv: NodeJS.ProcessEnv = env
): PullRequestAccess {
  return {
    ...hostForgeAccess(env),
    env,
    credentialEnv: async () => {
      const github = await deps();
      return projectCredentialEnv(() => github, credentialEnv);
    },
  };
}

/** `openPullRequestReads` over a host's own plugins (`hostAccess`). */
export const hostPullRequestReads = (
  ...host: Parameters<typeof hostAccess>
): (() => ReadPullRequest) => openPullRequestReads(hostAccess(...host));

/** `openBranchPullRequestReads` over a host's own plugins (`hostAccess`). */
export const hostBranchPullRequestReads = (
  ...host: Parameters<typeof hostAccess>
): (() => ReadBranchPullRequests) => openBranchPullRequestReads(hostAccess(...host));

type Answered = Exclude<Awaited<ReturnType<AskForge>>, Failed>;
/** `AskForge` with the commit read, which also says who answered: null when none claims the host. */
type AskAsProject = (
  request: ForgeAsk<'resolve' | 'pr.view' | 'pr.of-commit'>
) => Promise<(Answered & Pick<ForgeDispatchResult, 'plugin'>) | Failed>;

function repositoryOf(request: ForgeAsk<'pr.view' | 'pr.of-commit'>): RepoRef {
  if (request.op === 'pr.of-commit') return request.repo;
  const { selector } = request;
  return selector.kind === 'number' ? selector.ref.repo : selector.repo;
}

/** Asks as the project: `resolve` takes no credential, and every other read the project's. */
function asProject(
  access: PullRequestAccess,
  discovery: PluginDiscovery,
  codebaseId: string
): AskAsProject {
  return async request => {
    let env: NodeJS.ProcessEnv | undefined;
    let source: RepoCredentialSource | undefined;
    if (request.op !== 'resolve') {
      const repo = repositoryOf(request);
      source = repoCredentialSource(repo, discovery);
      if (source === undefined) return unclaimed(repo);
      try {
        env = await (await access.credentialEnv())(codebaseId, undefined, source);
      } catch (error) {
        return shown(
          {
            kind: 'no_credential',
            message: `Archon could not resolve the forge credential for this project (${errorLabel(error)})`,
          },
          "Check the project's GitHub App, or the login of the host that reads"
        );
      }
    }
    const { response, plugin, remedy } = await access.dispatch(
      { ...request, operationId: randomUUID() },
      {
        discovery,
        timeoutMs: READ_TIMEOUT_MS,
        ...(env === undefined ? {} : { credentialEnv: env, appRefreshInCredentialEnv: true }),
      }
    );
    if (response.ok) return { result: response.result, plugin };
    // Dispatch gives a remedy only for a missing credential.
    return shown(
      response.error,
      source && response.error.kind === 'unsupported_op' ? updateStep(source.plugin) : remedy
    );
  };
}

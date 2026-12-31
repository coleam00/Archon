/**
 * How a host, which has no run, reads a pull request by its URL or by its branch: through its
 * forge plugins, with the credential of the project the read is for (`projectCredentialEnv`
 * with no user): its GitHub App when there is one, else the login the process has. The server,
 * `workflow wake` and worktree cleanup read through here with their host's login, never a
 * person's token; `archon hold set` reads once with the login of whoever calls it.
 */
import { randomUUID } from 'node:crypto';
import type { RepoRef } from '@archon/forge';
import {
  repoCredentialSource,
  unsupportedOpRemedy,
  type ForgeDispatchResult,
  type RepoCredentialSource,
} from '@archon/forge/dispatch';
import { remoteHost, type PluginDiscovery } from '@archon/forge/discovery';
import type { ForgeError } from '@archon/forge/operations';
import {
  readPullRequestState,
  viewPullRequestOfHead,
  type AskForge,
  type Failed,
  type OpenPullRequestAnswer,
  type ReadOpenPullRequest,
  type ReadPullRequest,
} from '@archon/workflows/pull-request-read';
import type { WorkflowGithubDeps } from '@archon/workflows/run-credential-env';
import {
  discoveryError,
  hostForgeAccess,
  projectCredentialEnv,
  publicError,
  type ProjectCredentialEnv,
  type ProjectForgeAccess,
} from './project-forge-access';

/** A pass waits for each read, so one is stopped well before a plugin's own limit. */
const READ_TIMEOUT_MS = 30_000;

/** How a read reaches the forge; `credentialEnv` is made only when a read needs it. */
export type PullRequestAccess = Pick<ProjectForgeAccess, 'discover' | 'dispatch'> & {
  credentialEnv: () => Promise<ProjectCredentialEnv>;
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
    read: (ask: AskAsProject) => Promise<T>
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
      return await read(asProject(access, discovery, codebaseId));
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

/** `openPullRequestReads` for the open pull request of a branch: one opened set per pass. */
export function openBranchPullRequestReads(access: PullRequestAccess): () => ReadOpenPullRequest {
  return () => {
    const pass = onePass(access);
    return async (remote, branch, codebaseId) =>
      // No plugin can serve a remote without a host, such as a local path, so a broken plugin
      // says nothing about it.
      remoteHost(remote) === undefined
        ? { state: 'no_forge' }
        : pass(codebaseId, ask => readOpenPullRequest(ask, remote, branch));
  };
}

async function readOpenPullRequest(
  ask: AskAsProject,
  remote: string,
  branch: string
): Promise<OpenPullRequestAnswer> {
  const resolved = await ask({ op: 'resolve', remote });
  if ('failure' in resolved) return resolved;
  const { result, plugin } = resolved;
  if (result.op !== 'resolve' || result.value.kind !== 'resolved') {
    // Only an answer that no plugin gave means a plain Git server. A plugin that claims the
    // host and does not read the remote leaves the pull request unknown.
    if (plugin === null) return { state: 'no_forge' };
    return shown({
      kind: 'invalid_response',
      message: `forge plugin ${plugin.name} claims the remote's host but does not read the remote as a repository`,
    });
  }
  const found = await viewPullRequestOfHead(ask, result.value.repo, branch);
  if ('failure' in found) return found;
  return found.view === null ? { state: 'none' } : { state: 'open', url: found.view.pr.url };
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
): (() => ReadOpenPullRequest) => openBranchPullRequestReads(hostAccess(...host));

type Answered = Exclude<Awaited<ReturnType<AskForge>>, Failed>;
/** `AskForge` that also says which plugin answered; null when none claims the host. */
type AskAsProject = (
  request: Parameters<AskForge>[0]
) => Promise<(Answered & Pick<ForgeDispatchResult, 'plugin'>) | Failed>;

/** Asks as the project: `resolve` takes no credential, and `pr.view` takes the project's. */
function asProject(
  access: PullRequestAccess,
  discovery: PluginDiscovery,
  codebaseId: string
): AskAsProject {
  return async request => {
    let env: NodeJS.ProcessEnv | undefined;
    let source: RepoCredentialSource | undefined;
    if (request.op === 'pr.view') {
      const { selector } = request;
      const repo: RepoRef = selector.kind === 'number' ? selector.ref.repo : selector.repo;
      source = repoCredentialSource(repo, discovery);
      if (source === undefined)
        return shown({
          kind: 'no_plugin_for_host',
          message: `no forge plugin claims ${repo.host}`,
        });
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
      source && response.error.kind === 'unsupported_op'
        ? unsupportedOpRemedy(source.plugin)
        : remedy
    );
  };
}

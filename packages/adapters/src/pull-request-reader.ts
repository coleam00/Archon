/**
 * How a host, which has no run, reads a pull request: through its forge plugins, with the
 * credential of the project whose item waits for it (`projectCredentialEnv` with no user): its
 * GitHub App when there is one, else the login the process has. The server and `workflow wake`
 * read through here with their host's login, never a person's token; `archon hold set` reads
 * once with the login of whoever calls it.
 */
import { randomUUID } from 'node:crypto';
import type { RepoRef } from '@archon/forge';
import { repoCredentialSource } from '@archon/forge/dispatch';
import type { PluginDiscovery } from '@archon/forge/discovery';
import type { ForgeError } from '@archon/forge/operations';
import {
  readPullRequestState,
  type AskForge,
  type Failed,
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

/**
 * Opens a set of reads that share one plugin search: a host opens one per pass, so a plugin or
 * config that was repaired is used on the next pass without a restart.
 */
export function openPullRequestReads(access: PullRequestAccess): () => ReadPullRequest {
  return () => {
    let found: Promise<PluginDiscovery> | undefined;
    return async (url, codebaseId) => {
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
        return await readPullRequestState(asProject(access, discovery, codebaseId), url);
      } catch (error) {
        return shown({
          kind: 'process_failed',
          message: `The read failed before the forge answered (${errorLabel(error)})`,
        });
      }
    };
  };
}

/**
 * `openPullRequestReads` over a host's own plugins. `env` finds the plugins and their config;
 * the credential is read from `credentialEnv`.
 */
export function hostPullRequestReads(
  deps: () => WorkflowGithubDeps | Promise<WorkflowGithubDeps>,
  env: NodeJS.ProcessEnv = process.env,
  credentialEnv: NodeJS.ProcessEnv = env
): () => ReadPullRequest {
  return openPullRequestReads({
    ...hostForgeAccess(env),
    credentialEnv: async () => {
      const github = await deps();
      return projectCredentialEnv(() => github, credentialEnv);
    },
  });
}

/** Asks as the project: `resolve` takes no credential, and `pr.view` takes the project's. */
function asProject(
  access: PullRequestAccess,
  discovery: PluginDiscovery,
  codebaseId: string
): AskForge {
  return async request => {
    let env: NodeJS.ProcessEnv | undefined;
    if (request.op === 'pr.view') {
      const { selector } = request;
      const repo: RepoRef = selector.kind === 'number' ? selector.ref.repo : selector.repo;
      const source = repoCredentialSource(repo, discovery);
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
    const { response, remedy } = await access.dispatch(
      { ...request, operationId: randomUUID() },
      {
        discovery,
        timeoutMs: READ_TIMEOUT_MS,
        ...(env === undefined ? {} : { credentialEnv: env, appRefreshInCredentialEnv: true }),
      }
    );
    return response.ok ? { result: response.result } : shown(response.error, remedy);
  };
}

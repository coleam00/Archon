/**
 * How a host reads a project's repository on its forge: the plugins and dispatch, and the
 * credential each read takes. The server and the CLI both read through here, so one project
 * and user get the same credential on either.
 */
import { readForgeBlock } from '@archon/core/config/config-file';
import type { Codebase } from '@archon/core';
import type { ForgeError, ForgeRequest } from '@archon/forge/operations';
import { discoverPlugins, type PluginDiscovery } from '@archon/forge/discovery';
import {
  dispatchForge,
  type ForgeDispatchResult,
  type RepoCredentialSource,
} from '@archon/forge/dispatch';
import { ForgeConfigError, hostForgeDiscovery } from '@archon/forge/host-plugins';
import { GITHUB_COM_HOST, parseGitHubHost } from '@archon/git';
import {
  resolveUserGithubIdentity,
  resolveWorkflowGithubEnvironment,
  type WorkflowGithubDeps,
} from '@archon/workflows/run-credential-env';

type DispatchOptions = NonNullable<Parameters<typeof dispatchForge>[1]>;

export type ProjectCodebase = Pick<
  Codebase,
  'id' | 'kind' | 'repository_url' | 'name' | 'default_cwd' | 'storage_key'
>;

export interface ProjectForgeAccess {
  discover: () => Promise<PluginDiscovery>;
  dispatch: (
    request: ForgeRequest,
    options: Pick<
      DispatchOptions,
      'credentialEnv' | 'appRefreshInCredentialEnv' | 'signal' | 'timeoutMs'
    > & {
      discovery: PluginDiscovery;
    }
  ) => Promise<Pick<ForgeDispatchResult, 'response' | 'remedy'>>;
  /** The environment the forge credential is read from for this project and user. */
  credentialEnv: (
    codebase: ProjectCodebase,
    userId: string | undefined,
    /** Dispatch's own lookup of the plugin, host and variables the read takes its credential from. */
    source: RepoCredentialSource
  ) => Promise<NodeJS.ProcessEnv>;
}

/** `ProjectForgeAccess['credentialEnv']`, for a caller that may hold only the codebase's id. */
export type ProjectCredentialEnv = (
  codebase: ProjectCodebase | string,
  userId: string | undefined,
  source: RepoCredentialSource
) => Promise<NodeJS.ProcessEnv>;

/**
 * The forge as every host reaches it, through `hostForgeDiscovery`. The project's
 * credential is its own: the reader passes `credentialEnv` to each dispatch.
 */
export function hostForgeAccess(
  env: NodeJS.ProcessEnv = process.env
): Pick<ProjectForgeAccess, 'discover' | 'dispatch'> {
  return {
    discover: async () =>
      discoverPlugins(
        await hostForgeDiscovery(env, {
          readConfig: readForgeBlock,
        })
      ),
    dispatch: (request, options) => dispatchForge(request, { ...options, env }),
  };
}

/**
 * The credential environment for a project's forge read.
 *
 * Per-user GitHub governs GitHub reads only. A read on another forge takes its credential
 * from the server's environment, never from the user's GitHub identity: that token is not
 * the other forge's, even when the plugin reads a GitHub-style name such as `GH_TOKEN`.
 *
 * On a GitHub-family read where a per-user identity applies to the caller, the environment
 * holds only the variables dispatch reads for this read (`source.names`, which include a
 * configured `token_env`), each set to the user's own token when the repository is on
 * github.com, where that token is valid, and empty otherwise. Whether it is on github.com
 * is the GitHub host rule's answer for the repository's host, so `github.com:443` counts
 * whichever claim served it. Empty means refused: dispatch never borrows the host's login
 * for a name that is present. So a user with no token, or a read for a GitHub Enterprise
 * host, gets neither the shared token nor a github.com one.
 *
 * Without a per-user identity (per-user GitHub off, no user, or the opted-in org fallback)
 * a GitHub read gets what a run would: the shared environment under the App installation
 * token, when there is one.
 */
export function projectCredentialEnv(
  deps: () => WorkflowGithubDeps,
  env: NodeJS.ProcessEnv = process.env
): ProjectCredentialEnv {
  return async (codebase, userId, source) => {
    if (source.plugin.metadata.forge !== 'github') return env;
    const host = deps();
    const identity = await resolveUserGithubIdentity(host, userId);
    if (identity.kind !== 'none') {
      // The user's token, or '' for the scrub.
      const token = identity.env.GH_TOKEN;
      const githubCom =
        parseGitHubHost(`https://${source.repository}`)?.host === GITHUB_COM_HOST.host;
      return Object.fromEntries(source.names.map(name => [name, githubCom ? token : '']));
    }
    const { envVars = {} } = await resolveWorkflowGithubEnvironment(
      host,
      codebase,
      userId,
      { envVars: {} },
      { unselectedGitHubGit: 'inherit' }
    );
    return { ...env, ...envVars };
  };
}

/**
 * The error a caller of the read may see. Dispatch gives an `exitCode` only to the failure of a
 * plugin process, whose message can carry what the plugin printed, so that message is
 * replaced. Every other message is the host's or the forge's own, as `archon forge`
 * prints it: a broken `gh` login is `process_failed` too, and names its repair.
 */
export function publicError({ kind, message, exitCode }: ForgeError): {
  kind: ForgeError['kind'];
  message: string;
} {
  return {
    kind,
    message: exitCode === undefined ? message : 'The forge plugin could not be run.',
  };
}

/**
 * A failed plugin search, as a caller of the read may see it. A config refusal names the file,
 * key and reason, never a value; any other cause stays in the caller's log.
 */
export function discoveryError(error: unknown): ForgeError {
  const message =
    error instanceof ForgeConfigError ? error.message : 'forge plugin discovery failed';
  return { kind: 'process_failed', message };
}

/**
 * A project credential that did not resolve (`credentialEnv` threw). It names no plugin remedy:
 * the plugin's is about its own token, and this credential is Archon's to resolve. The cause may
 * name an account or an installation, so it stays in the caller's log.
 */
export const CREDENTIAL_UNRESOLVED: ForgeError = {
  kind: 'no_credential',
  message:
    "Archon could not resolve the forge credential for this project. Archon's log has the cause.",
};

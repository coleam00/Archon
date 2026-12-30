/**
 * How a start, and the check of a binding, reads its project's remote before the first node: as
 * the user the run works for. When the remote cannot be read, what the refusal says and what
 * fixes it.
 */
import { RemoteUnreadableError } from '@archon/git';
import { RUN_GITHUB_IDENTITY_HANDOFF_ENV } from '@archon/paths/github-token-env';
import {
  resolveRunGithubIdentity,
  type WorkflowGithubDeps,
} from '@archon/workflows/run-credential-env';
import type { UserGithubIdentity } from '@archon/workflows/utils/github-token-policy';
import { CONNECT_GITHUB_STEP } from '@archon/workflows/utils/workflow-requirements';
import type { Codebase } from '../schemas/codebase';

/**
 * Who a start or a check reads the remote as. `env` can hold a token, so it stays in
 * memory: never stored, never in a log.
 */
export interface RemoteReadIdentity {
  env: NodeJS.ProcessEnv;
  user: UserGithubIdentity['kind'];
}

/**
 * This process's env with `userId`'s GitHub credential, or its scrub, for reading the
 * remote as the user the run works for rather than as the process that starts it. Marked
 * as carrying the run's identity, so the engine's own App helper (`engineGitEnv`) does
 * not replace it. `codebase` is null for a checkout no project is registered at: the user's
 * token or scrub needs none.
 */
export async function remoteReadIdentity(
  deps: WorkflowGithubDeps,
  codebase: Pick<
    Codebase,
    'repository_url' | 'kind' | 'name' | 'default_cwd' | 'storage_key'
  > | null,
  userId: string | undefined
): Promise<RemoteReadIdentity> {
  const { user, env } = await resolveRunGithubIdentity(
    deps,
    codebase ?? undefined,
    userId,
    undefined,
    { unselectedGitHubGit: 'inherit' }
  );
  return { user, env: { ...process.env, ...env, [RUN_GITHUB_IDENTITY_HANDOFF_ENV]: '1' } };
}

/**
 * Why the remote could not be read, with the connect step when it was read with the scrub.
 * Git does not say whether the missing credential is the cause, so the step is conditional.
 * It comes before `reason`, on one line: a stored refusal is cut from its end, and a run's
 * shortened error always keeps its start.
 */
export function unreadableRemoteText(
  identity: RemoteReadIdentity | undefined,
  reason: string
): string {
  if (identity?.user !== 'scrubbed') return reason;
  return (
    'the run-as user has no usable GitHub connection, so the remote was read without a GitHub ' +
    'credential. If it is a private GitHub repository read over HTTPS, that user must ' +
    `${CONNECT_GITHUB_STEP} first. The read failed with: ${reason}`
  );
}

/**
 * Run `read` as `identity` (this process when unset). A remote it could not read is explained
 * by `unreadableRemoteText`; any other error is rethrown as it is, since callers read its type.
 */
export async function readRemoteAs<T>(
  identity: RemoteReadIdentity | undefined,
  read: (env: NodeJS.ProcessEnv | undefined) => Promise<T>
): Promise<T> {
  try {
    return await read(identity?.env);
  } catch (error) {
    if (identity?.user !== 'scrubbed' || !remoteWasUnreadable(error)) throw error;
    throw new Error(unreadableRemoteText(identity, (error as Error).message), { cause: error });
  }
}

/**
 * What fixes a remote `identity` could not read, for a binding that runs as `runAsUserId`. The
 * binding is not at fault, so removing it is never the advice.
 */
export function unreadableRemoteFix(identity: RemoteReadIdentity, runAsUserId: string): string {
  if (identity.user === 'scrubbed')
    return (
      `if the remote is a private GitHub repository, run-as user '${runAsUserId}' must ` +
      `${CONNECT_GITHUB_STEP}; otherwise restore access to the remote. Then check again`
    );
  const access =
    identity.user === 'connected'
      ? `the GitHub access of run-as user '${runAsUserId}'`
      : 'the GitHub access this install reads it with';
  return `restore access to the remote (its address, the network, or ${access}), then check again`;
}

/** Worktree creation wraps git's error more than once, so the whole cause chain is read. */
export function remoteWasUnreadable(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause)
    if (current instanceof RemoteUnreadableError) return true;
  return false;
}

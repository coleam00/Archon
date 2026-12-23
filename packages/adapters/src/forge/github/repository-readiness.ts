import { resolve } from 'path';
import type { Codebase, IGitHubAppAuthProvider } from '@archon/core';
import * as codebaseDb from '@archon/core/db/codebases';
import { setupAppRepository } from '@archon/core/handlers/forge-auth';
import { cloneMissingCheckout, RepositoryCloneError } from '@archon/core/handlers/managed-checkout';
import { findGitHubPatKey, GITHUB_PAT_KEYS } from '@archon/core/utils/github-auth-mode';
import { PublicMessageError } from '@archon/core/utils/public-message';
import {
  addSafeDirectory,
  syncRepository,
  toBranchName,
  toRepoPath,
  type GitError,
} from '@archon/git';
import { isExistingCheckout } from './checkout-readiness';
import { getLog } from './log';

/** What readiness reads from the adapter's auth: the mode and, in App mode, the clone token. */
export type ReadinessAuth =
  | { kind: 'pat' }
  | { kind: 'app'; provider: Pick<IGitHubAppAuthProvider, 'getInstallationToken'> };

// Webhook readiness runs before conversation locking; adapter instances can share a checkout.
const repositoryReadiness = new Map<string, Promise<void>>();

/**
 * Ensure repository is cloned and ready
 * Clone when no checkout exists (see isExistingCheckout)
 * For existing codebases: sync if shouldSync=true, skip if shouldSync=false
 * @param shouldSync - Whether to sync an existing clone (pass true to ensure latest code)
 */
export function ensureRepoReady(
  webUrl: string,
  auth: ReadinessAuth,
  owner: string,
  repo: string,
  defaultBranch: string,
  codebase: Codebase,
  shouldSync: boolean
): Promise<void> {
  const key = resolve(codebase.default_cwd);
  const prepare = () =>
    prepareRepository(webUrl, auth, owner, repo, defaultBranch, codebase, shouldSync);
  const previous = repositoryReadiness.get(key) ?? Promise.resolve();
  const pending = previous.then(prepare, prepare).finally(() => {
    if (repositoryReadiness.get(key) === pending) repositoryReadiness.delete(key);
  });
  repositoryReadiness.set(key, pending);
  return pending;
}

async function prepareRepository(
  webUrl: string,
  auth: ReadinessAuth,
  owner: string,
  repo: string,
  defaultBranch: string,
  project: Codebase,
  shouldSync: boolean
): Promise<void> {
  const repoPath = project.default_cwd;
  if (await isExistingCheckout(repoPath, owner, repo, project)) {
    await addSafeDirectory(toRepoPath(repoPath));
    await ensureRepositorySetup(auth, repoPath);
    if (shouldSync) await syncCheckout(auth, owner, repo, repoPath, defaultBranch);
    return;
  }
  await cloneIntoProject(webUrl, auth, owner, repo, project);
}

async function syncCheckout(
  auth: ReadinessAuth,
  owner: string,
  repo: string,
  repoPath: string,
  defaultBranch: string
): Promise<void> {
  getLog().info({ repoPath, defaultBranch }, 'github.repo_syncing');
  const syncResult = await syncRepository(toRepoPath(repoPath), toBranchName(defaultBranch));
  if (!syncResult.ok) throw gitFailure('sync', auth, owner, repo, syncResult.error);
}

async function cloneIntoProject(
  webUrl: string,
  auth: ReadinessAuth,
  owner: string,
  repo: string,
  project: Codebase
): Promise<void> {
  const repoPath = project.default_cwd;
  getLog().info({ owner, repo, repoPath }, 'github.repo_cloning');

  try {
    await cloneMissingCheckout(
      codebaseDb,
      project,
      `${webUrl}/${owner}/${repo}.git`,
      auth.kind === 'app' ? { githubAppAuth: auth.provider } : {}
    );
  } catch (error) {
    if (!(error instanceof RepositoryCloneError)) throw error;
    throw gitFailure('clone', auth, owner, repo, error.gitError, error);
  }
}

/** The one wording of a failed clone or sync, with the part of it the thread may show. */
function gitFailure(
  action: 'clone' | 'sync',
  auth: ReadinessAuth,
  owner: string,
  repo: string,
  error: GitError,
  cause?: Error
): PublicMessageError {
  const name = `${owner}/${repo}`;
  const failed = `Failed to ${action} ${name}`;
  const allPublic = (text: string): PublicMessageError =>
    new PublicMessageError(text, { cause, publicMessage: text });
  switch (error.code) {
    case 'permission_denied':
      return allPublic(`Authentication failed for ${name}. ${authenticationHint(auth)}`);
    case 'not_a_repo':
      // A sync reports it of the checkout, a clone of the remote.
      return allPublic(
        action === 'clone'
          ? `Repository ${name} not found or is private. Check repository access.`
          : `${failed}: its checkout is not a Git repository.`
      );
    case 'branch_not_found':
      return allPublic(`${failed}: branch '${error.branch}' was not found on the remote.`);
    case 'no_space':
      return allPublic(`${failed}: no space left on the server.`);
    case 'unknown':
      return new PublicMessageError(`${failed}: ${error.message}`, {
        cause,
        publicMessage: error.publicReason ? `${failed}: ${error.publicReason}.` : `${failed}.`,
      });
  }
}

function authenticationHint(auth: ReadinessAuth): string {
  if (auth.kind === 'app')
    return 'Check that the Archon GitHub App is installed on the org and has the Contents:Read permission.';
  // Name the key resolveGitHubTokenFromEnv took the clone token from.
  return `Check ${findGitHubPatKey(process.env) ?? GITHUB_PAT_KEYS.join(' or ')} permissions.`;
}

async function ensureRepositorySetup(auth: ReadinessAuth, repoPath: string): Promise<void> {
  // App mode requires a refreshable credential source after the
  // request-scoped clone token expires; `/clone` sets it up the same way.
  if (auth.kind === 'app') await setupAppRepository(repoPath);
}

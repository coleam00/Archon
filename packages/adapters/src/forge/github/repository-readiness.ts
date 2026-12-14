import { readdir, rm } from 'fs/promises';
import { resolve } from 'path';
import type { IGitHubAppAuthProvider } from '@archon/core';
import { repositoryCredentials, setupAppRepository } from '@archon/core/handlers/clone';
import { findGitHubPatKey, GITHUB_PAT_KEYS } from '@archon/core/utils/github-auth-mode';
import { ensureProjectStructure, resolveRepoProjectIdentity } from '@archon/paths';
import {
  addSafeDirectory,
  cloneRepository,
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
  codebase: { name: string; default_cwd: string },
  shouldSync: boolean
): Promise<void> {
  const key = resolve(codebase.default_cwd);
  const prepare = () =>
    prepareRepository(
      webUrl,
      auth,
      owner,
      repo,
      defaultBranch,
      codebase.default_cwd,
      codebase.name,
      shouldSync
    );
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
  repoPath: string,
  projectName: string,
  shouldSync: boolean
): Promise<void> {
  if (await isExistingCheckout(repoPath, owner, repo, projectName)) {
    await addSafeDirectory(toRepoPath(repoPath));
    await ensureRepositorySetup(auth, repoPath);
    if (shouldSync) await syncCheckout(repoPath, defaultBranch);
    return;
  }
  await cloneIntoProject(webUrl, auth, owner, repo, repoPath, projectName);
  await ensureRepositorySetup(auth, repoPath);
}

async function syncCheckout(repoPath: string, defaultBranch: string): Promise<void> {
  getLog().info({ repoPath, defaultBranch }, 'github.repo_syncing');
  const syncResult = await syncRepository(toRepoPath(repoPath), toBranchName(defaultBranch));
  if (syncResult.ok) return;
  getLog().error({ error: syncResult.error, repoPath, defaultBranch }, 'github.repo_sync_failed');
  const detail =
    syncResult.error.code === 'branch_not_found'
      ? `Branch '${defaultBranch}' not found`
      : gitErrorDetail(syncResult.error);
  throw new Error(
    `Failed to sync repository to ${defaultBranch}. ` +
      `Try /reset or check if the branch exists. Details: ${detail}`
  );
}

function gitErrorDetail(error: GitError): string {
  return 'message' in error ? error.message : error.code;
}

async function cloneIntoProject(
  webUrl: string,
  auth: ReadinessAuth,
  owner: string,
  repo: string,
  repoPath: string,
  projectName: string
): Promise<void> {
  getLog().info({ owner, repo, repoPath }, 'github.repo_cloning');

  // Create project structure (source/, worktrees/, artifacts/, logs/) before
  // cloning so worktree paths resolve correctly on first webhook clone.
  const storage = resolveRepoProjectIdentity(projectName, repoPath);
  if (!storage) throw new Error(`Cannot derive project storage for ${repoPath}`);
  await ensureProjectStructure(storage.owner, storage.repo);

  // `/clone` decides credentials through the same function, from the URL being cloned.
  const repoUrl = `${webUrl}/${owner}/${repo}.git`;
  const credentials = await repositoryCredentials(
    repoUrl,
    auth.kind === 'app' ? { githubAppAuth: auth.provider } : {}
  );

  // Readiness is serialized through cleanup, so an empty target cannot be
  // populated by a sibling webhook while this attempt owns it.
  let cloneOwnsTarget = true;
  try {
    cloneOwnsTarget = (await readdir(repoPath)).length === 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  await addSafeDirectory(toRepoPath(repoPath));
  const cloneResult = await cloneRepository(
    repoUrl,
    toRepoPath(repoPath),
    credentials ? { credentials } : undefined
  );
  if (cloneResult.ok) return;

  getLog().error({ error: cloneResult.error, owner, repo, repoPath }, 'github.repo_clone_failed');
  if (cloneOwnsTarget) await rm(repoPath, { recursive: true, force: true });
  throw cloneFailure(auth, owner, repo, cloneResult.error);
}

function cloneFailure(auth: ReadinessAuth, owner: string, repo: string, error: GitError): Error {
  if (error.code === 'not_a_repo') {
    return new Error(
      `Repository ${owner}/${repo} not found or is private. Check repository access.`
    );
  }
  if (error.code === 'permission_denied') {
    // In PAT mode, name the key resolveGitHubTokenFromEnv took the clone token from.
    const authHint =
      auth.kind === 'app'
        ? 'Check that the Archon GitHub App is installed on the org and has the Contents:Read permission.'
        : `Check ${findGitHubPatKey(process.env) ?? GITHUB_PAT_KEYS.join(' or ')} permissions.`;
    return new Error(`Authentication failed for ${owner}/${repo}. ${authHint}`);
  }
  return new Error(`Failed to clone ${owner}/${repo}: ${gitErrorDetail(error)}`);
}

async function ensureRepositorySetup(auth: ReadinessAuth, repoPath: string): Promise<void> {
  // App mode requires a refreshable credential source after the
  // request-scoped clone token expires; `/clone` sets it up the same way.
  if (auth.kind === 'app') await setupAppRepository(repoPath);
}

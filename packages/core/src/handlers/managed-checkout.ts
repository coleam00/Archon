/**
 * The checkout Archon makes for a project it clones: cloned beside the project's `source/`,
 * moved there under the registration lock, and removed when its registration fails.
 */
import { rename, rm, rmdir } from 'fs/promises';
import {
  cloneRepository as cloneGitRepository,
  addSafeDirectory,
  removeSafeDirectory,
  toRepoPath,
  type CloneCredentials,
} from '@archon/git';
import { createLogger, ensureProjectStructure, ProjectSourceOccupiedError } from '@archon/paths';
import { ProjectRegistrationError } from '../services/registration-remote';
import type { IWorkflowHostStore } from '../workflows/host-store';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('clone');
  return cachedLog;
}

export function refuseOccupiedSource(error: unknown): never {
  if (!(error instanceof ProjectSourceOccupiedError)) throw error;
  throw new ProjectRegistrationError(
    `${error.message}. Inspect ${error.sourcePath} and repair the registration. ` +
      'Preserve the workspace state, artifacts and logs.',
    { cause: error }
  );
}

export async function cloneCheckout(
  workingUrl: string,
  targetPath: string,
  credentials: CloneCredentials | undefined
): Promise<void> {
  const cloneResult = await cloneGitRepository(
    workingUrl,
    toRepoPath(targetPath),
    credentials ? { credentials } : undefined
  );
  if (!cloneResult.ok) {
    let detail: string;
    switch (cloneResult.error.code) {
      case 'not_a_repo':
        detail = 'Repository not found or unavailable. Check the URL and repository access.';
        break;
      case 'permission_denied':
        detail = 'Authentication failed. Check the configured forge token and repository access.';
        break;
      case 'no_space':
        detail = 'No space left at the clone destination.';
        break;
      case 'unknown':
        detail = cloneResult.error.message;
        break;
      default:
        detail = 'Git clone failed.';
        break;
    }
    throw new ProjectRegistrationError(`Failed to clone repository: ${detail}`);
  }
}

/**
 * Move a finished clone to its empty `source/`. Runs under the registration lock, so no other
 * clone creates or fills `source/` between these steps.
 */
export async function placeCheckout(
  clonePath: string,
  targetPath: string,
  project: { owner: string; repo: string }
): Promise<void> {
  await ensureProjectStructure(project.owner, project.repo).catch(refuseOccupiedSource);
  try {
    // Windows refuses to rename onto an existing directory, even an empty one.
    await rmdir(targetPath);
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    // ENOTDIR: a link to a directory. Windows and Linux report a full directory differently.
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'ENOTDIR') throw error;
    throw new ProjectRegistrationError(
      `Directory already exists: ${targetPath}\n\nNo matching codebase found in database. Remove the directory and re-clone.`,
      { cause: error }
    );
  }
  await rename(clonePath, targetPath);
}

/**
 * Run `work` on the checkout at `path` with Git trusting it, as checkout hooks and later Git
 * commands need where another user owns it (a bind mount), and take back a grant this added.
 */
export async function withTemporaryTrust(path: string, work: () => Promise<void>): Promise<void> {
  const granted = await addSafeDirectory(toRepoPath(path));
  try {
    await work();
  } finally {
    if (granted) {
      // An entry left behind names a path nothing uses again, so it must not fail the clone.
      await removeSafeDirectory(toRepoPath(path)).catch((err: unknown) => {
        getLog().warn({ err, path }, 'registration.temporary_trust_left');
      });
    }
  }
}

/**
 * Remove a fresh checkout whose registration failed: the private clone, or the one already at
 * `source/`, unless a committed row owns it. A failed removal reports both errors.
 */
export async function removeFailedCheckout(
  codebases: IWorkflowHostStore['codebases'],
  checkout: { clonePath: string } | { targetPath: string },
  registrationError: unknown
): Promise<void> {
  // Where the checkout still is: cleanup can fail before the move, after it, or after the delete.
  let leftover: string | undefined =
    'clonePath' in checkout ? checkout.clonePath : checkout.targetPath;
  const remove = async (path: string): Promise<void> => {
    leftover = path;
    // Git already removed a clone that failed.
    await rm(path, { recursive: true, force: true });
    leftover = undefined;
  };
  try {
    if ('clonePath' in checkout) await remove(checkout.clonePath);
    else await codebases.removeUnregisteredCheckout(checkout.targetPath, remove);
  } catch (cleanupError) {
    getLog().error({ path: leftover, err: cleanupError }, 'registration.checkout_cleanup_failed');
    throw new AggregateError(
      [registrationError, cleanupError],
      `${errorMessage(registrationError)} ` +
        `Checkout cleanup failed${leftover ? ` at ${leftover}` : ''}: ${errorMessage(cleanupError)}`,
      { cause: registrationError }
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

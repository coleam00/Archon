/**
 * The checkout Archon makes for a project it clones: cloned beside the project's `source/`,
 * moved there under the registration lock, and removed when it could not be placed.
 */
import { randomUUID } from 'node:crypto';
import { rename, rm, rmdir } from 'fs/promises';
import { basename, dirname, join, resolve } from 'path';
import {
  cloneRepository as cloneGitRepository,
  addSafeDirectory,
  removeSafeDirectory,
  toRepoPath,
  type CloneCredentials,
  type GitError,
} from '@archon/git';
import {
  createLogger,
  ensureProjectStorage,
  getManagedSourcePath,
  ProjectSourceOccupiedError,
} from '@archon/paths';
import { removeCheckoutUnlessRegistered } from '../services/project-registration-identity';
import {
  assertSavedCheckoutRemote,
  ProjectRegistrationError,
  savedCheckoutState,
} from '../services/registration-remote';
import { installRemoteAliases } from '../services/remote-aliases';
import type { Codebase } from '../schemas/codebase';
import type { IWorkflowHostStore } from '../workflows/host-store';
import { missingCheckoutMessage } from '../utils/codebase-path';
import {
  type AppCloneAuth,
  appRepository,
  repositoryCredentials,
  setupAppRepository,
} from './forge-auth';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('clone');
  return cachedLog;
}

const OCCUPIED_SOURCE_PUBLIC =
  "Something else is in the folder for this project's checkout, so Archon left it in place and did not clone.";

export function refuseOccupiedSource(error: unknown): never {
  if (!(error instanceof ProjectSourceOccupiedError)) throw error;
  throw new ProjectRegistrationError(
    `${error.message}. Inspect ${error.sourcePath} and repair the registration. ` +
      'Preserve the workspace state, artifacts and logs.',
    { cause: error, publicMessage: OCCUPIED_SOURCE_PUBLIC }
  );
}

/** Git refused or failed the clone; `gitError` is its typed reason. */
export class RepositoryCloneError extends ProjectRegistrationError {
  constructor(
    detail: string,
    readonly gitError: GitError
  ) {
    super(`Failed to clone repository: ${detail}`);
  }
}

async function cloneCheckout(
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
    throw new RepositoryCloneError(detail, cloneResult.error);
  }
}

/** What a private clone is made from. `prepare` finishes it before anyone else can see it. */
export interface CloneSource {
  url: string;
  credentials: CloneCredentials | undefined;
  prepare: (clonePath: string) => Promise<void>;
}

/**
 * Clone into a hidden sibling of `targetPath` that belongs to this caller alone, and return its
 * path. A clone that fails is removed; one that is killed leaves a sibling no later call reads.
 */
export async function clonePrivately(
  codebases: IWorkflowHostStore['codebases'],
  targetPath: string,
  { url, credentials, prepare }: CloneSource
): Promise<string> {
  // A sibling, so the move is one rename. The suffix is short because Windows limits the
  // length of every path the clone writes.
  const clonePath = join(
    dirname(targetPath),
    `.${basename(targetPath)}.cloning-${randomUUID().slice(0, 8)}`
  );
  try {
    await withTemporaryTrust(clonePath, async () => {
      await cloneCheckout(url, clonePath, credentials);
      await prepare(clonePath);
    });
  } catch (error) {
    await removeFailedCheckout(codebases, { clonePath }, error);
    throw error;
  }
  return clonePath;
}

/**
 * Move a finished clone to its empty `source/`, once `ensureStorage` has made the project's
 * directories. Runs under the registration lock, so no other clone creates or fills `source/`
 * between these steps.
 */
export async function placeCheckout(
  clonePath: string,
  targetPath: string,
  ensureStorage: () => Promise<void>
): Promise<void> {
  await ensureStorage().catch(refuseOccupiedSource);
  try {
    // Windows refuses to rename onto an existing directory, even an empty one.
    await rmdir(targetPath);
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    // ENOTDIR: a link to a directory. Windows and Linux report a full directory differently.
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'ENOTDIR') throw error;
    throw new ProjectRegistrationError(
      `Directory already exists: ${targetPath}\n\nSomething other than an empty directory is there, ` +
        'so Archon left it in place. Check what it holds, move or remove it, then add the project again.',
      { cause: error, publicMessage: OCCUPIED_SOURCE_PUBLIC }
    );
  }
  await rename(clonePath, targetPath);
}

/** The managed `source/` a project is registered at, or null when its checkout is not Archon's. */
export function managedCheckoutPath(project: Codebase): string | null {
  const managedSource = getManagedSourcePath(project);
  if (managedSource === null) return null;
  const path = resolve(project.default_cwd);
  return path === resolve(managedSource) ? path : null;
}

/**
 * Clone `url` into the missing managed checkout of a registered project and return its current
 * row. A missing checkout Archon does not manage is refused: it may be on an unmounted volume.
 */
export async function cloneMissingCheckout(
  codebases: IWorkflowHostStore['codebases'],
  project: Codebase,
  url: string,
  options: AppCloneAuth
): Promise<Codebase> {
  const managedPath = managedCheckoutPath(project);
  if (!managedPath)
    throw new ProjectRegistrationError(missingCheckoutMessage(project.name, project.default_cwd), {
      publicMessage:
        "This project's checkout is missing, and Archon does not manage it, so it was not cloned again.",
    });
  const remoteUrl = project.repository_url ?? url;
  await assertSavedCheckoutRemote(
    managedPath,
    remoteUrl,
    managedPath,
    await installRemoteAliases(remoteUrl)
  );
  const appSource = appRepository(url, options);
  return restoreManagedCheckout(codebases, project, managedPath, {
    url,
    credentials: await repositoryCredentials(url, options),
    prepare: async path => {
      if (appSource) await setupAppRepository(path);
    },
  });
}

/**
 * Clone a registered project again into its missing or empty managed checkout at `targetPath`,
 * and return its current row once a complete checkout is there: this caller's, or the one
 * another caller placed first.
 */
async function restoreManagedCheckout(
  codebases: IWorkflowHostStore['codebases'],
  existing: Codebase,
  targetPath: string,
  source: CloneSource
): Promise<Codebase> {
  // Refuses an occupied `source/` before a long clone. A clone that then fails leaves the empty
  // `source/` that `project rename --repository` accepts. Locked, because Windows cannot move
  // another caller's clone onto a `source/` made meanwhile.
  await codebases
    .withRegistrationLock(() => ensureProjectStorage(existing))
    .catch(refuseOccupiedSource);
  await addSafeDirectory(toRepoPath(targetPath));
  const clonePath = await clonePrivately(codebases, targetPath, source);

  let placed = false;
  let current: Codebase;
  try {
    current = await codebases.withRegistrationLock(async registered => {
      const row = registered.find(({ id }) => id === existing.id);
      if (
        !row ||
        managedCheckoutPath(row) !== targetPath ||
        row.repository_url !== existing.repository_url
      ) {
        throw new ProjectRegistrationError(
          `Project "${existing.name}" was removed, moved or pointed at another repository while ` +
            'its checkout was cloned, so the clone was not used. Add the project again.',
          {
            publicMessage:
              'The project was removed, moved or pointed at another repository while it was cloned.',
          }
        );
      }
      // PostgreSQL can run this again; the checkout this placed is then present.
      if ((await savedCheckoutState(targetPath, targetPath)) !== 'present') {
        await placeCheckout(clonePath, targetPath, () => ensureProjectStorage(row));
        placed = true;
      }
      return row;
    });
  } catch (error) {
    // A placed checkout is complete and its row owns it, whatever failed after the move.
    if (!placed) await removeFailedCheckout(codebases, { clonePath }, error);
    throw error;
  }
  if (placed) return current;

  await rm(clonePath, { recursive: true, force: true }).catch((err: unknown) => {
    // The project is ready; only this caller's spare clone is left.
    getLog().warn({ err, path: clonePath }, 'registration.spare_clone_left');
  });
  const remoteUrl = current.repository_url ?? source.url;
  await assertSavedCheckoutRemote(
    targetPath,
    remoteUrl,
    targetPath,
    await installRemoteAliases(remoteUrl)
  );
  return current;
}

/**
 * Run `work` on the checkout at `path` with Git trusting it, as checkout hooks and later Git
 * commands need where another user owns it (a bind mount), and take back a grant this added.
 */
async function withTemporaryTrust(path: string, work: () => Promise<void>): Promise<void> {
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
    else await removeCheckoutUnlessRegistered(codebases, checkout.targetPath, remove);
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

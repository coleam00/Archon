import { tellOperator } from '@archon/paths/operator-warning';
import { createHash, randomUUID } from 'node:crypto';
import { realpath, rename, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getGitCheckoutIdentity, GitFailure } from '@archon/git';
import {
  createLogger,
  isPathInside,
  getProjectStoragePaths,
  resolveProjectStorageKey,
  parseOwnerRepo,
  toSafeNameSegment,
  type ProjectStorageIdentity,
} from '@archon/paths';
import { parseGitRemote } from '@archon/paths/git-remote';
import type { Codebase } from '../schemas/codebase';
import type { IWorkflowHostStore } from '../workflows/host-store';

export type ProjectIdentity = Pick<Codebase, 'kind' | 'name' | 'default_cwd' | 'storage_key'> &
  Partial<Pick<Codebase, 'repository_url'>>;

export function storageRoot(project: ProjectStorageIdentity): string {
  return getProjectStoragePaths(resolveProjectStorageKey(project, project.default_cwd)).root;
}

async function existingPhysicalPath(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function isCheckoutRegistered(
  path: string,
  registered: RegisteredProjects
): Promise<boolean> {
  const checkout = (await existingPhysicalPath(path)) ?? resolve(path);
  for (const project of registered) {
    if (await projectClaimsCheckout(project, checkout)) return true;
  }
  return false;
}

type RegisteredProjects = readonly Pick<ProjectIdentity, 'kind' | 'name' | 'default_cwd'>[];

/**
 * Under the registration lock, move a checkout no project claims to a hidden sibling no
 * registration names; a claimed one stays and `remove` is not called. `remove` deletes the moved
 * checkout after the lock is released, also when the locked step rejects after the move: moving
 * it back could replace a checkout registered at `path` once the lock is gone.
 */
export async function removeCheckoutUnlessRegistered(
  codebases: Pick<IWorkflowHostStore['codebases'], 'withRegistrationLock'>,
  path: string,
  remove: (detached: string) => Promise<void>
): Promise<void> {
  let detached: string | undefined;
  try {
    await codebases.withRegistrationLock(async registered => {
      // PostgreSQL can run this again; the checkout must move only once.
      if (detached) return;
      if (!(await isCheckoutRegistered(path, registered))) detached = await detachCheckout(path);
    });
  } catch (error) {
    if (!detached) throw error;
    const moved = detached;
    await remove(moved).catch((removeError: unknown) => {
      throw new AggregateError(
        [error, removeError],
        `${errorMessage(error)} Removing the checkout detached to ${moved} also failed: ${errorMessage(removeError)}`,
        { cause: error }
      );
    });
    throw error;
  }
  if (detached) await remove(detached);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A same-directory rename is one short step under the registration lock, so the slow
 * recursive delete can run after it.
 */
async function detachCheckout(path: string): Promise<string> {
  const checkout = resolve(path);
  const detached = join(dirname(checkout), `.${basename(checkout)}.removing-${randomUUID()}`);
  await rename(checkout, detached);
  return detached;
}

/**
 * A project claims a checkout that contains, or sits inside, its path, and a repository
 * also claims the Git directories its checkout keeps elsewhere.
 */
async function projectClaimsCheckout(
  project: Pick<ProjectIdentity, 'kind' | 'name' | 'default_cwd'>,
  checkout: string
): Promise<boolean> {
  // An invalid relative stored path names no checkout; resolving it would claim this process's directory.
  if (!isAbsolute(project.default_cwd)) return false;
  const physicalCwd = await readablePhysicalPath(project);
  const cwd = physicalCwd ?? resolve(project.default_cwd);
  if (
    isPathInside(checkout, cwd, { includeRoot: true }) ||
    isPathInside(cwd, checkout, { includeRoot: true })
  )
    return true;
  if (project.kind === 'folder' || !physicalCwd) return false;
  const metadata = await readableGitMetadata(physicalCwd);
  return metadata.some(dir => isPathInside(checkout, dir, { includeRoot: true }));
}

/**
 * A registered project's physical path. An unreadable path is compared lexically
 * instead: one broken project must not block cleanup for every other checkout.
 */
async function readablePhysicalPath(
  project: Pick<ProjectIdentity, 'name' | 'default_cwd'>
): Promise<string | null> {
  try {
    return await existingPhysicalPath(project.default_cwd);
  } catch (error) {
    createLogger('registration.identity').warn(
      { err: error, project: project.name, path: project.default_cwd },
      'registration.checkout_identity_unavailable'
    );
    tellOperator(
      `The checkout of project '${project.name}' could not be read: ${(error as Error).message}`
    );
    return null;
  }
}

/** A registered checkout's Git directories, which a linked worktree keeps outside itself. */
async function readableGitMetadata(cwd: string): Promise<string[]> {
  try {
    const identity = await getGitCheckoutIdentity(cwd);
    return await Promise.all([identity.gitDir, identity.commonGitDir].map(dir => realpath(dir)));
  } catch (error) {
    // The project's own path is still protected by the containment check; its broken
    // Git metadata must not block cleanup for every other checkout.
    createLogger('registration.identity').warn(
      { err: error, path: cwd },
      'registration.checkout_identity_unavailable'
    );
    tellOperator(`The Git directories of ${cwd} could not be read: ${(error as Error).message}`);
    return [];
  }
}

/**
 * The `n`th candidate name for a project. A new repo's storage root comes from an
 * `owner/repo` name, or from its folder name when the name is bare, so a repo
 * suffix is written as a safe `owner/repo` pair (bare names under `_local`) for
 * the root to move with it.
 */
function candidateName(kind: Codebase['kind'], derived: string, n: number): string {
  if (n === 1) return derived;
  if (kind === 'folder') return `${derived}-${n}`;
  const { owner, repo } = parseOwnerRepo(derived) ?? { owner: '_local', repo: derived };
  return `${owner}/${toSafeNameSegment(repo)}-${n}`;
}

/** The registered project whose storage is `root`, compared as a case-insensitive filesystem does. */
export function projectAtStorageRoot<T extends ProjectStorageIdentity>(
  root: string,
  registered: readonly T[]
): T | undefined {
  return registered.find(project => storageRoot(project).toLowerCase() === root.toLowerCase());
}

/** A project not registered yet: registration records its storage identity. */
export type NewProject = Omit<ProjectIdentity, 'storage_key'>;

export function allocateProjectName(
  project: NewProject,
  registered: readonly ProjectIdentity[]
): string {
  const names = new Set(registered.map(codebase => codebase.name.toLowerCase()));
  for (let n = 1; ; n++) {
    const name = candidateName(project.kind, project.name, n);
    if (
      !names.has(name.toLowerCase()) &&
      !projectAtStorageRoot(storageRoot({ ...project, name, storage_key: null }), registered)
    )
      return name;
  }
}

export function resolveRegistrationUrl(url: string, cwd: string): string {
  const value = url.trim();
  if (value.startsWith('file:')) return fileURLToPath(value);
  if (isAbsolute(value)) return resolve(value);
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !/^[^/]+:/.test(value)) return resolve(cwd, value);
  return value;
}

async function localRemoteIdentity(path: string): Promise<string> {
  // Local targets without a repository retain their path identity: Git may
  // rewrite that spelling to a repository elsewhere. Access errors still surface.
  const physicalPath = await existingPhysicalPath(path);
  if (!physicalPath) return `file:${path}`;
  if (!(await stat(physicalPath)).isDirectory()) return `file:${physicalPath}`;
  try {
    const { commonGitDir } = await getGitCheckoutIdentity(physicalPath);
    return `file:${await realpath(commonGitDir)}`;
  } catch (error) {
    if (error instanceof GitFailure && error.kind === 'not_repository')
      return `file:${physicalPath}`;
    throw error;
  }
}

/**
 * Other addresses of a forge host: `host[:port]` to the host it is, as the forge's plugin
 * declares them. `installRemoteAliases` answers this install's.
 */
export type RemoteAliases = Readonly<Record<string, string>>;

/**
 * Compare transport spellings without conflating servers (a non-default port is
 * another server) or case-sensitive repo paths. A remote the parser cannot read
 * equals only its own spelling, hashed because it may embed a credential. A server that
 * is a key of `remoteAliases` is the host it maps to.
 */
export async function remoteIdentity(
  url: string,
  remoteAliases: RemoteAliases,
  cwd = process.cwd()
): Promise<string> {
  url = resolveRegistrationUrl(url, cwd);
  if (isAbsolute(url)) return localRemoteIdentity(url);
  const parsed = parseGitRemote(url);
  if (parsed.kind === 'unrecognized')
    return `unrecognized:${createHash('sha256').update(url).digest('hex')}`;
  const { endpoint, repository } = parsed.remote;
  const canonical = Object.entries(remoteAliases)
    .find(([alias]) => alias.toLowerCase() === endpoint)?.[1]
    .toLowerCase();
  const host = canonical ?? parsed.remote.host;
  return `${canonical ?? endpoint}/${host === 'github.com' ? repository.toLowerCase() : repository}`;
}

import type { Codebase } from '../types';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import { isPathInside, projectKeyForCodebase } from '@archon/paths';
import { canonicalPath } from '@archon/paths/canonical-path';
import {
  findRepoRoot,
  CanonicalRepoPathUnavailableError,
  getCanonicalRepoPath,
  getGitCheckoutIdentity,
  type GitCheckoutIdentity,
} from '@archon/git';
import { ProjectRegistrationError } from './registration-remote';

/**
 * `read` once per checkout, for one read that resolves many: each resolution runs git. The
 * promise is shared, so resolutions made at once share it too, and a failure reaches each.
 * Make one per read and never keep it at module level: registrations change between reads.
 */
export function oncePerCheckout<T>(read: (cwd: string) => Promise<T>): (cwd: string) => Promise<T> {
  const reads = new Map<string, Promise<T>>();
  return cwd => {
    let known = reads.get(cwd);
    if (known === undefined) {
      known = read(cwd);
      reads.set(cwd, known);
    }
    return known;
  };
}

export interface CodebaseCheckoutResolverDeps {
  findCodebaseByDefaultCwd: (cwd: string) => Promise<Codebase | null>;
  listCodebaseClaims: () => Promise<readonly Codebase[]>;
  getCanonicalRepoPath: (path: string) => Promise<string>;
  getGitCheckoutIdentity: (path: string) => Promise<GitCheckoutIdentity>;
}

type CheckoutLookupDeps = Pick<
  CodebaseCheckoutResolverDeps,
  'findCodebaseByDefaultCwd' | 'listCodebaseClaims'
> &
  Partial<Pick<CodebaseCheckoutResolverDeps, 'getCanonicalRepoPath' | 'getGitCheckoutIdentity'>>;

/**
 * Resolve a checkout to an existing codebase without remote or branch inference.
 *
 * Exact registration wins. A linked worktree then uses its Git-proven primary checkout.
 * When that primary has no row, or Git cannot name it (`--separate-git-dir` keeps no
 * reverse pointer), the final tier matches Git's exact common directory against registered
 * repository checkouts and rejects ambiguity. That tier is how a sibling finds a project an
 * older version registered at another linked worktree, while that worktree exists.
 */
export async function findCodebaseForCheckoutPath(
  cwd: string,
  deps: CheckoutLookupDeps
): Promise<Codebase | null> {
  cwd = await canonicalPath(cwd);
  const exact = await deps.findCodebaseByDefaultCwd(cwd);
  if (exact) return exact;
  const primaryPath = await primaryCheckoutPath(cwd, deps);
  // Not a linked worktree, or not a Git checkout at all: there is nothing to inherit, and a
  // non-Git path must not reach the Git identity read below.
  if (primaryPath === cwd) return null;
  if (primaryPath !== undefined) {
    const primary = await deps.findCodebaseByDefaultCwd(primaryPath);
    // A folder row is exact-only: its identity is not inherited through a worktree.
    if (primary) return primary.kind === 'repo' ? primary : null;
  }
  return findCodebaseByCommonGitDir(cwd, deps);
}

/**
 * The project a repository root registers as: the codebase the checkout resolves to,
 * else the one row an older version registered at a subdirectory of this same checkout.
 * Registration returns that row instead of adding a second project for one repository.
 */
export async function findRegisteredCheckout(
  root: string,
  deps: CheckoutLookupDeps
): Promise<Codebase | null> {
  const found = await findCodebaseForCheckoutPath(root, deps);
  if (found) return found;
  root = await canonicalPath(root);
  const inside: Codebase[] = [];
  for (const codebase of await deps.listCodebaseClaims()) {
    if (
      codebase.kind !== 'repo' ||
      !isAbsolute(codebase.default_cwd) ||
      !isPathInside(root, codebase.default_cwd)
    )
      continue;
    // A row whose path is gone cannot be shown to be in this checkout.
    const owner = await findRepoRoot(codebase.default_cwd).catch(() => null);
    if (owner && (await canonicalPath(owner)) === root) inside.push(codebase);
  }
  if (inside.length > 1) {
    const paths = inside.map(codebase => codebase.default_cwd).join(', ');
    const fix = 'Remove all but one.';
    throw new ProjectRegistrationError(
      `Repository ${root} is registered as several projects at its subdirectories: ${paths}. ${fix}`,
      { fixes: [fix] }
    );
  }
  return inside[0] ?? null;
}

/**
 * The checkout's primary path in canonical form (the checkout itself when it is not a linked
 * worktree), or undefined when Git cannot name one (`--separate-git-dir`).
 */
async function primaryCheckoutPath(
  cwd: string,
  deps: Partial<Pick<CodebaseCheckoutResolverDeps, 'getCanonicalRepoPath'>> = {}
): Promise<string | undefined> {
  try {
    // The primary path comes from `git worktree list` (forward slashes on
    // Windows); `default_cwd` is stored in canonical form.
    return await canonicalPath(await (deps.getCanonicalRepoPath ?? getCanonicalRepoPath)(cwd));
  } catch (error) {
    if (!(error instanceof CanonicalRepoPathUnavailableError)) throw error;
    return undefined;
  }
}

/**
 * The checkout a repository registers as: its primary checkout, so every linked worktree
 * resolves to one project. A `--separate-git-dir` worktree has no pointer back to a primary
 * and registers as itself. Registration and its preview both read the project's settings here.
 */
export async function repositoryRegistrationPath(checkout: string): Promise<string> {
  return (await primaryCheckoutPath(checkout)) ?? checkout;
}

/**
 * A checkout that shares its Git common directory with more than one registered codebase, so
 * which project it is in cannot be said. Typed so a bulk reader can isolate this one checkout
 * without matching the message.
 */
export class CheckoutCodebaseAmbiguousError extends Error {
  readonly fixes: readonly string[];

  constructor(
    readonly cwd: string,
    readonly commonGitDir: string,
    paths: string
  ) {
    const fix = 'Register this exact checkout or remove the ambiguity.';
    super(
      `Checkout ${cwd} matches multiple registered codebases through Git directory ` +
        `${commonGitDir}: ${paths}. ${fix}`
    );
    this.fixes = [fix];
    this.name = 'CheckoutCodebaseAmbiguousError';
  }
}

/** The one registered repository checkout that shares the checkout's Git common directory. */
async function findCodebaseByCommonGitDir(
  cwd: string,
  deps: CheckoutLookupDeps
): Promise<Codebase | null> {
  const readIdentity = deps.getGitCheckoutIdentity ?? getGitCheckoutIdentity;
  const checkoutIdentity = await readIdentity(cwd);
  const matches: Codebase[] = [];
  for (const codebase of await deps.listCodebaseClaims()) {
    if (await sharesCommonGitDir(codebase, checkoutIdentity, readIdentity)) matches.push(codebase);
  }

  if (matches.length > 1) {
    const paths = matches.map(codebase => codebase.default_cwd).join(', ');
    throw new CheckoutCodebaseAmbiguousError(cwd, checkoutIdentity.commonGitDir, paths);
  }
  return matches[0] ?? null;
}

async function sharesCommonGitDir(
  codebase: Codebase,
  checkoutIdentity: GitCheckoutIdentity,
  readIdentity: (path: string) => Promise<GitCheckoutIdentity>
): Promise<boolean> {
  // A relative stored path would resolve against this process's directory.
  if (codebase.kind === 'folder' || !isAbsolute(codebase.default_cwd)) return false;
  try {
    const registeredIdentity = await readIdentity(codebase.default_cwd);
    return resolve(registeredIdentity.commonGitDir) === resolve(checkoutIdentity.commonGitDir);
  } catch {
    // A stale registered path cannot own the live checkout identity.
    return false;
  }
}

export async function resolveCodebaseForPath(
  cwd: string,
  deps: CheckoutLookupDeps & {
    findCodebaseByPathPrefix: (cwd: string) => Promise<Codebase | null>;
  }
): Promise<{ codebase: Codebase | null; repoRoot: string | null }> {
  cwd = await canonicalPath(cwd);
  const exact = await deps.findCodebaseByDefaultCwd(cwd);
  if (exact?.kind === 'folder') return { codebase: exact, repoRoot: null };
  // Repository roots always come from Git: runs record this string as their working
  // path, and on Windows it differs from the canonical `default_cwd` (separators,
  // 8.3 short names), so returning `cwd` would mismatch the runs recorded there.
  const repoRoot = await findRepoRoot(cwd);
  if (exact) return { codebase: exact, repoRoot };
  const parent = await deps.findCodebaseByPathPrefix(cwd);
  if (parent?.kind === 'folder') {
    const insideFolder = repoRoot ? relative(parent.default_cwd, repoRoot) : null;
    // A nested repository owns its checkout; an enclosing repository cannot
    // override a folder the operator explicitly registered inside it.
    if (
      insideFolder === null ||
      insideFolder === '..' ||
      insideFolder.startsWith(`..${sep}`) ||
      isAbsolute(insideFolder) ||
      insideFolder === ''
    ) {
      return { codebase: parent, repoRoot: null };
    }
  }
  return {
    // The same owner registration answers with, an older version's subdirectory row
    // included, so a run's plan and its launch agree on the project.
    codebase: repoRoot ? await findRegisteredCheckout(repoRoot, deps) : parent,
    repoRoot,
  };
}

/** The project registered at `cwd`, or null when none is registered there yet. */
export async function registeredProjectForPath(
  cwd: string,
  deps: Parameters<typeof resolveCodebaseForPath>[1]
): Promise<Codebase | null> {
  return (await resolveCodebaseForPath(cwd, deps)).codebase;
}

/**
 * The key of the project registered at `cwd`, or null when none is registered there yet.
 * Resource-start preparation resolves `cwd` the same way and registers an unknown checkout
 * as a new project, so null is never a project that already exists.
 */
export async function registeredProjectKeyForPath(
  cwd: string,
  deps: Parameters<typeof resolveCodebaseForPath>[1]
): Promise<string | null> {
  const { codebase } = await resolveCodebaseForPath(cwd, deps);
  return codebase ? projectKeyForCodebase(codebase, codebase.default_cwd) : null;
}

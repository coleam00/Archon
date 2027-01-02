/**
 * Project and codebase paths: a project's identity, its storage key, and the
 * directory tree under `workspaces/` that every project kind gets.
 */

import { join, basename, dirname, isAbsolute, resolve, relative } from 'path';
import { createHash } from 'node:crypto';
import { mkdir, symlink, lstat, readdir, readlink, rmdir, unlink } from 'fs/promises';
import { sameDirectory } from './canonical-path';
import { parseGitRemote } from './git-remote';
import { getArchonWorkspacesPath, isPathInside } from './home-paths';
import { isMissingPathError } from './missing-path';

/** Valid characters for owner/repo segments (GitHub-compatible, no path traversal) */
const SAFE_NAME_CHARS = 'a-zA-Z0-9._-';
const SAFE_NAME = new RegExp(`^[${SAFE_NAME_CHARS}]+$`);
const UNSAFE_NAME_CHAR = new RegExp(`[^${SAFE_NAME_CHARS}]`, 'g');

/** Replace each character {@link parseOwnerRepo} rejects in a segment with `-`. */
export function toSafeNameSegment(value: string): string {
  return value.replace(UNSAFE_NAME_CHAR, '-');
}

/**
 * Parse "owner/repo" from a codebase name string.
 * Returns null if the name doesn't match exactly "owner/repo" format (no nested slashes).
 * Rejects path traversal characters and non-GitHub-compatible names.
 */
export function parseOwnerRepo(name: string): { owner: string; repo: string } | null {
  const parts = name.split('/');
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  if (!owner || !repo) return null;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  if (!SAFE_NAME.test(owner) || !SAFE_NAME.test(repo)) return null;
  return { owner, repo };
}

/**
 * Derive the `{ owner, repo }` storage identity of a *repo*-kind project from its
 * name and directory: how registration chooses the key it records, and how a row
 * with no recorded key still resolves. A project's storage is never read from here
 * directly; {@link resolveProjectStorageKey} prefers the recorded key.
 *
 * - A `name` in exact `owner/repo` form (clones, web-registered repos) → that
 *   owner/repo.
 * - Otherwise — most commonly a no-remote local repo registered under its bare
 *   directory basename — the working directory's basename scoped under the
 *   `_local` pseudo-owner, mirroring what registration writes to disk.
 *   `basename()` never contains a path separator, so the only traversal risk is
 *   `..`; that, `.`, and an empty segment return null so the caller can fall
 *   back to cwd-local storage.
 */
export function resolveRepoProjectIdentity(
  name: string,
  cwd: string
): { owner: string; repo: string } | null {
  const parsed = parseOwnerRepo(name);
  if (parsed) return parsed;
  const repo = basename(cwd);
  if (repo === '' || repo === '.' || repo === '..') return null;
  return { owner: '_local', repo };
}

/**
 * Get the project root directory for a given owner/repo.
 * Returns: ~/.archon/workspaces/owner/repo/
 */
export function getProjectRoot(owner: string, repo: string): string {
  return join(getArchonWorkspacesPath(), owner, repo);
}

/**
 * Get the source directory (clone or symlink target) for a project.
 * Returns: ~/.archon/workspaces/owner/repo/source/
 */
export function getProjectSourcePath(owner: string, repo: string): string {
  return join(getProjectRoot(owner, repo), 'source');
}

/**
 * Get the worktrees directory for a project.
 * Returns: ~/.archon/workspaces/owner/repo/worktrees/
 */
export function getProjectWorktreesPath(owner: string, repo: string): string {
  return getStoragePathsForRoot(getProjectRoot(owner, repo)).worktreesDir;
}

/**
 * Restrict a workflow name or scope key to a single filesystem-safe path
 * segment. Any character outside `[a-zA-Z0-9_-]` becomes `_`, so a stray
 * separator or `..` can never escape the scopes directory. Distinct inputs can
 * collide (e.g. `a.b` and `a_b`) — scope dirs hold per-node files keyed by node
 * id, so a collision co-mingles two scopes' artifacts rather than corrupting
 * either. Falls back to `'_'` for an empty input.
 */
export function sanitizeScopeSegment(value: string): string {
  const safe = value.replace(/[^a-zA-Z0-9_-]/g, '_');
  return safe.length > 0 ? safe : '_';
}

/**
 * The storage identity of a project, in the exact three shapes Archon can
 * resolve. This is the *one* key the whole codebase derives output paths from:
 * a registered repo (`owner/repo` or the `_local/<basename>` pseudo-owner), a
 * folder project (`_folder/<slug>`), or an unregistered working directory
 * (`@cwd/<basename>-<digest>`).
 *
 * It exists because the identity → storage rule was previously implemented
 * three times at three different levels of correctness (the executor handled
 * all kinds, the CLI's `continue` handled two, the two HTTP artifact routes
 * handled one), so a folder project's artifacts were unreachable from the
 * console while the run wrote them happily to disk (#2200).
 */
export type ProjectStorageKey =
  | { kind: 'repo'; owner: string; repo: string }
  | { kind: 'folder'; slug: string }
  | { kind: 'cwd'; cwd: string };

/**
 * The output roots every project kind has. Composed from one project root so
 * the tree is identical no matter which key resolved it.
 */
export interface ProjectStoragePaths {
  /** `~/.archon/workspaces/<...>/` — the project root all output hangs off. */
  root: string;
  /** Parent of the `runs/` and `scopes/` layouts. */
  artifactsRoot: string;
  /** Directory holding `<run-id>.jsonl` execution logs. */
  logsDir: string;
  /** `$STATE_DIR` — per-PROJECT cross-run state, shared by every workflow. */
  stateRoot: string;
  /**
   * Parent of the `runs/<run-id>/` layout holding each run's frozen workflow source.
   *
   * A sibling of `artifactsRoot`, deliberately not inside it: `$ARTIFACTS_DIR` is the
   * run's output channel, handed to every node and listed for humans, and the frozen
   * pack is neither an output nor something a node should be able to reach by that
   * path.
   */
  workflowSourceRoot: string;
  /** Where a repo project's isolation worktrees are checked out; folder projects have none. */
  worktreesDir: string;
}

/**
 * What a project's storage resolves from. `storage_key` is the identity recorded
 * with the project (`owner/repo`, `_local/<dir>`, `_folder/<slug>`); null means a
 * row an older version wrote that nobody has renamed or moved since. It is required
 * so that a caller reading only some project columns cannot omit it unnoticed.
 */
export interface ProjectStorageIdentity {
  kind?: string | null;
  name: string;
  default_cwd: string;
  storage_key: string | null;
}

/**
 * Resolve the {@link ProjectStorageKey} for a codebase row (or its absence).
 * This is the single source of truth that keeps the executor, both HTTP
 * artifact routes, the worktree base and the CLI in agreement about where a
 * project's output lives.
 *
 * A recorded `storage_key` alone decides, so a project's name is a label. Without
 * one the identity is derived, in the order registration writes to disk:
 * - `kind: 'folder'` → `_folder/<slug>`, slugified from the display name
 *   ({@link slugifyFolderName}); folder projects never have an `owner/repo`
 *   name.
 * - anything else (including a NULL/absent `kind` on rows created before the
 *   column existed) → repo-kind, via {@link resolveRepoProjectIdentity}, which
 *   is the only thing that bridges the DB's bare basename for no-remote local
 *   repos to the `_local/<basename>` pseudo-owner on disk.
 * - no codebase, or a name+cwd that resolves to nothing → the unregistered
 *   working directory itself.
 *
 * Takes a structural value object rather than a `Codebase` row type on purpose:
 * `@archon/paths` has zero `@archon/*` dependencies and must stay that way.
 */
export function resolveProjectStorageKey(
  codebase: ProjectStorageIdentity | null | undefined,
  cwd: string
): ProjectStorageKey {
  if (codebase) {
    if (codebase.storage_key !== null) return recordedStorageKey(codebase, codebase.storage_key);
    if (codebase.kind === 'folder') {
      return { kind: 'folder', slug: slugifyFolderName(codebase.name) };
    }
    const identity = resolveRepoProjectIdentity(codebase.name, codebase.default_cwd);
    if (identity) {
      return { kind: 'repo', owner: identity.owner, repo: identity.repo };
    }
  }
  return { kind: 'cwd', cwd };
}

/**
 * Read a recorded key. It becomes a path, so anything but two plain directory names
 * throws. `undefined` throws too: a SQL select can claim the column in its type and
 * leave it out of its text, and falling back to the name would split the project.
 */
function recordedStorageKey(
  project: ProjectStorageIdentity,
  recorded: string | undefined
): ProjectStorageKey {
  if (recorded === undefined)
    throw new Error(`Project "${project.name}" was read without its storage_key`);
  const [owner, repo, ...rest] = recorded.split('/');
  const isFolder = project.kind === 'folder';
  if (
    !isDirectoryName(owner) ||
    !isDirectoryName(repo) ||
    rest.length > 0 ||
    (isFolder && owner !== FOLDER_OWNER)
  )
    throw new Error(`Project "${project.name}" has an invalid storage_key: ${recorded}`);
  return isFolder ? { kind: 'folder', slug: repo } : { kind: 'repo', owner, repo };
}

/** One path component on this platform (a backslash separates only on Windows). */
function isDirectoryName(segment: string | undefined): segment is string {
  return !!segment && segment !== '.' && segment !== '..' && basename(segment) === segment;
}

/**
 * The storage key a project's row records: the one it has, or for a project with none
 * (`storage_key` null) exactly where it resolves today. Null for a legacy relative path
 * such as `.`, which names no directory of its own; recording one would tie the project
 * to this process's directory.
 *
 * It is also the key a registered row is found by and listed with. Null means the row has no
 * key of its own, so no lookup may match it by key; {@link projectKeyForCodebase} would
 * answer with this process's directory instead.
 */
export function storageKeyToRecord(project: ProjectStorageIdentity): string | null {
  const key = resolveProjectStorageKey(project, project.default_cwd);
  switch (key.kind) {
    case 'repo':
      return `${key.owner}/${key.repo}`;
    case 'folder':
      return `${FOLDER_OWNER}/${key.slug}`;
    case 'cwd':
      return isAbsolute(key.cwd)
        ? projectKeyForStorageRoot(getProjectStoragePaths(key).root)
        : null;
  }
}

/** What decides which checkout is a project's clone: its storage identity and its remote. */
export interface ProjectCheckoutIdentity extends ProjectStorageIdentity {
  repository_url: string | null;
}

/**
 * The owner and repository directory a remote is cloned under: its last two path
 * segments. A single-segment remote keeps its host and port, as written, as the owner, so
 * repositories on two ports of one host stay apart. A source the remote parser does not read,
 * such as the relative path `mirrors/app.git`, is a path: its parent directory and base name.
 * Null when the source names no two directories.
 */
export function cloneOwnerRepo(source: string): { owner: string; repo: string } | null {
  const parsed = parseGitRemote(source);
  let owner: string | undefined;
  let repo: string | undefined;
  if (parsed.kind === 'git') {
    const { authority, segments } = parsed.remote;
    repo = segments.at(-1);
    owner = segments.at(-2) ?? authority;
  } else {
    repo = basename(source).replace(/\.git$/, '');
    const parent = dirname(source);
    owner = parent === '.' ? undefined : basename(parent);
    // A login and host can hold a credential, and these names are stored, shown and logged.
    if ([owner, repo].some(name => name && /:.*[@?#]|[@?#].*:/.test(name))) return null;
  }
  if (!isDirectoryName(owner) || !isDirectoryName(repo)) return null;
  // A backslash separates on Windows only, and a home may be read from both.
  return /[\\\0]/.test(owner + repo) ? null : { owner, repo };
}

/**
 * The managed `source/` a project's clone lives in, or null when it has none. An `owner/repo`
 * storage key names it. A `_local` key does not: it is a checkout registered by path, or a clone
 * whose name does not fit {@link parseOwnerRepo} (`_git/My%20Service`) and which lives where its
 * remote puts it. Such a source counts only when the project is registered there; repairing
 * another checkout onto it would hide the refusal that names `project move`.
 */
export function getManagedSourcePath(project: ProjectCheckoutIdentity): string | null {
  const key = resolveProjectStorageKey(project, project.default_cwd);
  if (key.kind !== 'repo') return null;
  const source = getProjectSourcePath(key.owner, key.repo);
  if (key.owner !== '_local') return source;
  const cloned = project.repository_url === null ? null : cloneOwnerRepo(project.repository_url);
  const sources = cloned ? [source, getProjectSourcePath(cloned.owner, cloned.repo)] : [source];
  return sources.find(path => relative(path, project.default_cwd) === '') ?? null;
}

/**
 * The checkout Archon cloned for a project: its managed `source/`, when the project is
 * registered exactly there. Null for a checkout registered by path anywhere else, also inside
 * the workspaces, and for a relative legacy path, which names no directory. This decides whether
 * Archon may move or delete a checkout. A repository the operator put at exactly that `source/`
 * and registered by path counts as a clone: nothing stored tells the two apart.
 *
 * Compares the paths as text and never by their real path: a repository registered in place
 * has a `source` link to the operator's checkout, so a real-path comparison would hand that
 * checkout to Archon. `relative` ignores case on Windows, as the file system there does.
 */
export function managedCheckoutPath(project: ProjectCheckoutIdentity): string | null {
  if (!isAbsolute(project.default_cwd)) return null;
  const source = getManagedSourcePath(project);
  if (source === null || relative(source, project.default_cwd) !== '') return null;
  return resolve(project.default_cwd);
}

/**
 * Compose the output roots for a storage key. Every kind resolves UNDER
 * `ARCHON_HOME` — including `'cwd'`, which maps to the `@cwd` namespace.
 *
 * The `'cwd'` mapping is deliberately external: the engine used to write an unregistered
 * run's artifacts and logs to `<cwd>/.archon/`, i.e. into the user's repository, where a
 * worktree teardown destroyed them and `git status` showed them. Relocating it is a breaking
 * change accepted in #2200 so that EVERY run's output is retrievable from one tree.
 *
 * An unregistered directory keys on a lexical SHA-256 of `resolve(cwd)`: pass a
 * {@link canonicalPath} path to match the CLI's key. `@` starts no repo
 * owner, and 190 basename bytes + '-' + 64 hex digits fit a 255-byte name.
 */
export function getProjectStoragePaths(key: ProjectStorageKey): ProjectStoragePaths {
  let root: string;
  switch (key.kind) {
    case 'repo':
      root = getProjectRoot(key.owner, key.repo);
      break;
    case 'folder':
      root = getFolderProjectRoot(key.slug);
      break;
    case 'cwd': {
      const cwd = resolve(key.cwd);
      const name = sanitizeScopeSegment(basename(cwd)).slice(0, 190);
      root = getProjectRoot('@cwd', `${name}-${createHash('sha256').update(cwd).digest('hex')}`);
      break;
    }
  }
  return getStoragePathsForRoot(root);
}

/**
 * The project key a storage root is filed under: its path below the workspaces
 * directory with `/` separators (`owner/repo`, `_folder/<slug>`, `@cwd/<basename>-<digest>`).
 * Project-scoped state documents use it as their identity, so every surface that
 * names a project derives it here. A root outside the workspaces directory has
 * no key and throws rather than yielding a `..` path.
 */
export function projectKeyForStorageRoot(root: string): string {
  const workspaces = getArchonWorkspacesPath();
  if (!isPathInside(workspaces, root))
    throw new Error(`Project storage root is not inside the workspaces directory: ${root}`);
  return relative(resolve(workspaces), resolve(root)).split('\\').join('/');
}

/** {@link projectKeyForStorageRoot} for a codebase row, or for an unregistered `cwd`. */
export function projectKeyForCodebase(
  codebase: ProjectStorageIdentity | null | undefined,
  cwd: string
): string {
  return projectKeyForStorageRoot(
    getProjectStoragePaths(resolveProjectStorageKey(codebase, cwd)).root
  );
}

/**
 * Compose the output roots from an already-resolved project root — the branch
 * taken when a run recorded its `output_root` at start and must NOT re-derive
 * identity (a project removed and registered again would otherwise orphan its artifacts, #1192).
 * Shares the layout rule with {@link getProjectStoragePaths} so a persisted root
 * and a freshly-derived one can never disagree about where `artifacts/` lives.
 *
 * Callers passing a value that came from the DB must gate it on
 * {@link isInsideArchonHome} first — this function is a pure composer and
 * trusts its input.
 */
export function getStoragePathsForRoot(root: string): ProjectStoragePaths {
  return {
    root,
    artifactsRoot: join(root, 'artifacts'),
    logsDir: join(root, 'logs'),
    stateRoot: join(root, 'state'),
    workflowSourceRoot: join(root, 'workflow-source'),
    worktreesDir: join(root, 'worktrees'),
  };
}

// =============================================================================
// Folder-project ("_folder") path functions
// =============================================================================
//
// Folder projects (kind: 'folder') run without Archon-managed git — a multi-repo root
// or a plain ops folder. They run in place at their real directory, so there is
// no `source/` symlink and no `worktrees/` directory. Their named artifact and
// log storage lives under a `_folder` pseudo-owner, mirroring the `_local`
// pseudo-owner convention used for locally-registered repos.

/** The pseudo-owner folder projects are stored under. */
const FOLDER_OWNER = '_folder';

/**
 * Slugify the name a folder project is registered with into a filesystem-safe segment.
 * Registration records the result, so a later rename does not change it.
 * Lowercases, keeps `[a-z0-9._-]`, collapses any other run of characters to a
 * single `-`, and trims leading/trailing `-`. The result always satisfies
 * {@link SAFE_NAME}. Falls back to `'folder'` when the name slugifies to empty
 * (e.g. a name that is entirely separators or unicode).
 *
 * Distinct display names can slugify alike (e.g. "My App" and "my-app" both →
 * "my-app"); registration suffixes a new project's name until its slug is free.
 */
export function slugifyFolderName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.length > 0 && SAFE_NAME.test(slug) ? slug : 'folder';
}

/**
 * Get the project root directory for a folder project.
 * Returns: ~/.archon/workspaces/_folder/<slug>/
 */
export function getFolderProjectRoot(slug: string): string {
  return join(getArchonWorkspacesPath(), FOLDER_OWNER, slug);
}

/**
 * Ensure the on-disk storage directories for a folder project exist.
 * Creates artifacts/ and logs/ under _folder/<slug>/ (no source/ or worktrees/ —
 * folder projects run at their real path and are never git-isolated).
 */
export async function ensureFolderProjectStructure(slug: string): Promise<void> {
  const { artifactsRoot, logsDir } = getStoragePathsForRoot(getFolderProjectRoot(slug));
  await Promise.all([artifactsRoot, logsDir].map(dir => mkdir(dir, { recursive: true })));
}

/** A project's `source` path already holds something other than the requested checkout. */
export class ProjectSourceOccupiedError extends Error {
  constructor(
    readonly sourcePath: string,
    /** What is there: a link, which Archon may have made itself, a file, or a real checkout. */
    readonly occupant: 'link' | 'file' | 'checkout',
    message: string
  ) {
    super(message);
    this.name = 'ProjectSourceOccupiedError';
  }
}

/** Create the directories every repo project has beside its source. */
async function ensureDirsBesideSource(owner: string, repo: string): Promise<void> {
  const { worktreesDir, artifactsRoot, logsDir } = getStoragePathsForRoot(
    getProjectRoot(owner, repo)
  );
  await Promise.all(
    [worktreesDir, artifactsRoot, logsDir].map(dir => mkdir(dir, { recursive: true }))
  );
}

/**
 * Create the directory structure (source/, worktrees/, artifacts/, logs/) of a project whose
 * source is a real directory, such as a managed clone. A project that links to a local
 * checkout uses {@link createProjectSourceSymlink} alone.
 * Safe to call multiple times - uses recursive mkdir.
 */
export async function ensureProjectStructure(owner: string, repo: string): Promise<void> {
  const source = getProjectSourcePath(owner, repo);

  await Promise.all([
    mkdir(source, { recursive: true }).catch(async (error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
        const isLink = (await lstat(source)).isSymbolicLink();
        throw new ProjectSourceOccupiedError(
          source,
          isLink ? 'link' : 'file',
          `Source path at ${source} is occupied by a ${isLink ? 'broken link' : 'file'}`
        );
      }
      throw error;
    }),
    ensureDirsBesideSource(owner, repo),
  ]);
}

/**
 * Create the storage directories a project resolves to. A project whose name and path
 * resolve to no storage of its own is refused.
 */
export async function ensureProjectStorage(project: ProjectStorageIdentity): Promise<void> {
  const key = resolveProjectStorageKey(project, project.default_cwd);
  switch (key.kind) {
    case 'cwd':
      throw new Error(`Cannot derive project storage for ${project.default_cwd}`);
    case 'folder':
      return ensureFolderProjectStructure(key.slug);
    case 'repo':
      return ensureProjectStructure(key.owner, key.repo);
  }
}

/**
 * Create the directory structure of a project whose source is a link to a local directory.
 * Do not call {@link ensureProjectStructure} first: it creates the directory the link replaces,
 * which makes concurrent callers fail.
 * If the source already names the same directory as `targetPath` (a link to it, or that
 * directory itself, however either is spelled), it's a no-op; if it names another directory
 * or holds a file, it throws `ProjectSourceOccupiedError`. Concurrent callers for the same
 * target all succeed: a caller that finds the source changed under it inspects it again.
 */
export async function createProjectSourceSymlink(
  owner: string,
  repo: string,
  targetPath: string
): Promise<void> {
  const linkPath = getProjectSourcePath(owner, repo);
  await ensureDirsBesideSource(owner, repo);
  // Where a link appears in one step (POSIX), concurrent callers only move the source from a
  // leftover empty directory to absent to a link. A pass that fails means another caller took
  // one of those two steps, so the third pass finds the link, however many callers there are.
  // Windows makes a junction from an empty directory, so this bound is not proven there.
  for (let attempt = 1; ; attempt++) {
    try {
      await linkProjectSource(linkPath, targetPath);
      return;
    } catch (error) {
      if (attempt >= 3 || !isConcurrentChangeError(error)) throw error;
    }
  }
}

/**
 * Delete the `source` link of a project registered by path, never what it points to, which may
 * be the folder the link is in. Anything else at that path stays. The link is not compared with
 * the project's path: after `project move` it names the old one.
 */
export async function removeProjectSourceLink(project: ProjectStorageIdentity): Promise<void> {
  const key = resolveProjectStorageKey(project, project.default_cwd);
  if (key.kind !== 'repo') return;
  const source = getProjectSourcePath(key.owner, key.repo);
  try {
    if ((await lstat(source)).isSymbolicLink()) await unlink(source);
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }
}

/** One inspect-and-link pass; resolves once the source names `targetPath`. */
async function linkProjectSource(linkPath: string, targetPath: string): Promise<void> {
  const stats = await lstat(linkPath).catch((error: unknown) => {
    if (!isMissingPathError(error)) throw error;
    return null;
  });
  if (stats?.isSymbolicLink()) {
    if (await sameDirectory(linkPath, targetPath)) return;
    const existing = await readlink(linkPath);
    throw new ProjectSourceOccupiedError(
      linkPath,
      'link',
      `Source symlink at ${linkPath} already points to ${existing}, expected ${targetPath}`
    );
  }
  if (stats) {
    if (!stats.isDirectory()) {
      throw new ProjectSourceOccupiedError(
        linkPath,
        'file',
        `Source path at ${linkPath} already contains a file; expected ${targetPath}`
      );
    }
    const entries = await readdir(linkPath);
    if (entries.length > 0) {
      if (await sameDirectory(linkPath, targetPath)) return;
      throw new ProjectSourceOccupiedError(
        linkPath,
        'checkout',
        `Source directory at ${linkPath} already contains another checkout; expected ${targetPath}`
      );
    }
    // Remove the empty directory an older registration or an unfinished clone left. rmdir, never
    // a recursive rm: a concurrent caller may have replaced it with its link by now.
    await rmdir(linkPath);
  }
  await symlink(targetPath, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

/** A filesystem error a concurrent caller changing the source causes; the next pass sees why. */
function isConcurrentChangeError(error: unknown): boolean {
  if (!(error instanceof Error && 'code' in error)) return false;
  return error.code === 'EEXIST' || error.code === 'ENOENT' || error.code === 'ENOTDIR';
}

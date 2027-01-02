/**
 * Database operations for codebases
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { isAbsolute, resolve } from 'node:path';
import {
  ActiveContainerEnvironmentsError,
  ActiveWorktreeEnvironmentsError,
} from './codebase-delete-error';
import { ACTIVE_CONTAINER_ENVIRONMENT_PREDICATE } from './isolation-environment-predicates';
import { assertAbsoluteDefaultCwd, defaultCwdKey, isSameDefaultCwd } from './codebase-path';
export { InvalidCodebaseDefaultCwdError } from './codebase-path';
import { pool, getDatabase, getDatabaseType, getDialect } from './connection';
import type { IDatabase } from './adapters/types';
import {
  codebaseUpdateFields,
  type Codebase,
  type CreateCodebaseInput,
  type UpdateCodebaseInput,
} from '../schemas/codebase';
import {
  createLogger,
  captureCodebaseRegistered,
  storageKeyToRecord,
  getProjectSourcePath,
  isPathInside,
  parseOwnerRepo,
} from '@archon/paths';
import {
  allocateProjectName,
  resolveRegistrationUrl,
} from '../services/project-registration-identity';
import {
  findRemoteOwner,
  assertProjectRegistrationAvailable,
  readRemoteIdentities,
  type RemoteIdentityReader,
} from '../services/registration-remote';
import { installRemoteAliases } from '../services/remote-aliases';
import { projectLocationMove } from '../services/project-locations';
import {
  dropsSshPort,
  followInCheckout,
  planProjectFollow,
  projectNameHolder,
  type ProjectFollow,
  ProjectFollowRefusedError,
  ProjectRemoteHeldError,
  remoteWithoutSshPort,
} from '../services/project-follow';
import { maskRemoteCredentials } from '@archon/paths/git-remote';
import { PREVIOUS_REMOTE, releasePreviousRemote } from '@archon/git/remote-urls';

function validateCodebase<T extends Pick<Codebase, 'name' | 'default_cwd'>>(row: T): T {
  assertAbsoluteDefaultCwd(row.default_cwd, row.name);
  return row;
}

export type CodebaseRegistration = Pick<Codebase, 'id' | 'name' | 'kind'> & {
  stored_default_cwd: Codebase['default_cwd'];
};

/** Administrative metadata stays readable so invalid registrations can be repaired or removed. */
export async function listCodebaseRegistrations(): Promise<readonly CodebaseRegistration[]> {
  const result = await pool.query<CodebaseRegistration>(
    'SELECT id, name, kind, default_cwd AS stored_default_cwd FROM remote_agent_codebases ORDER BY name ASC'
  );
  return result.rows;
}

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('db.codebases');
  return cachedLog;
}

export async function createCodebase(
  data: CreateCodebaseInput,
  options: { place?: () => Promise<void>; readIdentity?: RemoteIdentityReader } = {}
): Promise<Codebase> {
  return insertCodebase(data, false, options);
}

/** Forge registrations own managed source paths, so allocation must move that path with the name. */
export async function createManagedCodebase(data: CreateCodebaseInput): Promise<Codebase> {
  return insertCodebase(data, true);
}

async function insertCodebase(
  data: CreateCodebaseInput,
  managed: boolean,
  { place, readIdentity }: { place?: () => Promise<void>; readIdentity?: RemoteIdentityReader } = {}
): Promise<Codebase> {
  assertAbsoluteDefaultCwd(data.default_cwd, data.name);
  // Reading every registered project's remote identity runs git for seconds. Inside the
  // transaction it would hold SQLite's write lock that long (the adapter takes it at
  // BEGIN), stalling every other writer on the install. The reads happen here; the
  // transaction reads only rows that are new or changed since. A folder project owns no
  // remote, so nothing is read for it. The aliases are read here too, as that can start
  // plugin processes.
  const remoteAliases =
    data.kind === 'folder' ? {} : await installRemoteAliases(data.repository_url ?? null);
  const knownIdentities =
    data.kind === 'folder'
      ? undefined
      : await readRemoteIdentities(
          (await pool.query<Codebase>('SELECT * FROM remote_agent_codebases')).rows,
          remoteAliases,
          undefined,
          readIdentity
        );
  let placed = false;
  const result = await registrationTransaction(async (query, registered) => {
    let project = { ...data, kind: data.kind ?? 'repo' };
    if (managed) {
      if (project.repository_url)
        project.repository_url = resolveRegistrationUrl(
          project.repository_url,
          project.default_cwd
        );
      const segments = project.name.split('/');
      if (segments.length > 2 && segments.every(segment => parseOwnerRepo(`owner/${segment}`))) {
        project.name = `${segments[0]}/${segments.slice(1).join('-')}`;
      }
      const name = allocateProjectName(project, registered);
      const identity = parseOwnerRepo(name);
      project = {
        ...project,
        name,
        default_cwd: identity
          ? getProjectSourcePath(identity.owner, identity.repo)
          : project.default_cwd,
      };
    }
    await assertProjectRegistrationAvailable(
      project,
      registered,
      remoteAliases,
      knownIdentities,
      readIdentity
    );
    // PostgreSQL reruns this callback after a deadlock or serialization failure
    // (`retryConflicts`); the checkout must move only once.
    if (place && !placed) {
      await place();
      placed = true;
    }
    return query<Codebase>(
      'INSERT INTO remote_agent_codebases (name, repository_url, default_cwd, default_branch, ai_assistant_type, kind, storage_key) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *',
      [
        project.name,
        project.repository_url ?? null,
        project.default_cwd,
        project.default_branch ?? null,
        project.ai_assistant_type ?? null,
        project.kind,
        storageKeyToRecord({ ...project, storage_key: null }),
      ]
    );
  });
  if (!result.rows[0]) {
    throw new Error('Failed to create codebase: INSERT succeeded but no row returned');
  }
  // Anonymous count-only telemetry (activation funnel: install → registered a
  // project). Every registration path (the projectAdd operation, a first
  // workflow run, webhook readiness) funnels through this INSERT — no name/path/URL is ever sent.
  captureCodebaseRegistered();
  return validateCodebase(result.rows[0]);
}

// Retain the shipped rename lock key so registrations serialize with older binaries' renames too.
const CODEBASE_IDENTITY_LOCK = JSON.stringify(['codebase-rename']);

type TransactionQuery = Parameters<Parameters<IDatabase['withTransaction']>[0]>[0];

/**
 * A transaction that holds the lock registrations, renames and checkout placement share, with
 * every row as stored. PostgreSQL reruns `work` after a deadlock or serialization failure.
 */
async function registrationTransaction<T>(
  work: (query: TransactionQuery, registered: readonly Codebase[]) => Promise<T>
): Promise<T> {
  return getDatabase().withTransaction(async query => {
    // SQLite holds its write lock from BEGIN.
    if (getDatabaseType() === 'postgresql') {
      await query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        CODEBASE_IDENTITY_LOCK,
      ]);
    }
    return work(query, (await query<Codebase>('SELECT * FROM remote_agent_codebases')).rows);
  });
}

export async function withRegistrationLock<T>(
  work: (registered: readonly Codebase[]) => Promise<T>
): Promise<T> {
  return registrationTransaction((_query, registered) => work(registered));
}

export async function getCodebase(id: string): Promise<Codebase | null> {
  const result = await pool.query<Codebase>('SELECT * FROM remote_agent_codebases WHERE id = $1', [
    id,
  ]);
  const row = result.rows[0];
  return row ? validateCodebase(row) : null;
}

export async function findCodebaseByRepoUrl(repoUrl: string): Promise<Codebase | null> {
  const remoteAliases = await installRemoteAliases(repoUrl);
  const owner = await findRemoteOwner(await listCodebaseClaims(), repoUrl, remoteAliases);
  return owner && validateCodebase(owner);
}

export async function findCodebaseByDefaultCwd(defaultCwd: string): Promise<Codebase | null> {
  // Matched in application code: Windows spells one directory several ways (see defaultCwdKey).
  const result = await pool.query<Codebase>(
    'SELECT * FROM remote_agent_codebases ORDER BY created_at DESC'
  );
  const row = result.rows.find(row => isSameDefaultCwd(row.default_cwd, defaultCwd));
  return row ? validateCodebase(row) : null;
}

/**
 * Find a codebase whose `default_cwd` equals `cwdPath` or is a true ancestor
 * DIRECTORY of it (boundary-anchored on the path separator). Used for
 * subdirectory runs (worktree subdirs, or a subdirectory of a folder-project
 * root) where an exact `findCodebaseByDefaultCwd` match returns null.
 *
 * Matching is done in application code, NOT via SQL `LIKE default_cwd || '%'`,
 * which was wrong on two counts: (1) `_`/`%` in a stored path are LIKE
 * wildcards, and (2) a bare `%` suffix has no separator boundary, so a sibling
 * directory sharing a name prefix (`/x/platform` vs `/x/platform-staging`)
 * would match. Both paths are compared by their `defaultCwdKey`. Returns the
 * most specific (longest `default_cwd`) match.
 */
export async function findCodebaseByPathPrefix(cwdPath: string): Promise<Codebase | null> {
  const result = await pool.query<Codebase>('SELECT * FROM remote_agent_codebases');
  let best: { row: Codebase; rootLength: number } | null = null;
  for (const row of result.rows) {
    if (!isAbsolute(row.default_cwd)) continue;
    const root = defaultCwdKey(row.default_cwd);
    if (!isPathInside(root, defaultCwdKey(cwdPath), { includeRoot: true, lexical: true })) continue;
    // Rank on the normalized root: isPathInside matched it, and a stored spelling
    // with trailing separators would otherwise outrank a nested codebase.
    const rootLength = resolve(row.default_cwd).length;
    if (best === null || rootLength > best.rootLength) best = { row, rootLength };
  }
  return best?.row ?? null;
}

/**
 * Error thrown when an UPDATE matched no codebase row (row deleted between
 * fetch and update). Lets callers distinguish "row gone" from operational
 * DB failures (connection refused, timeout, constraint violation).
 */
export class CodebaseNotFoundError extends Error {
  constructor(public codebaseId: string) {
    super(`Codebase ${codebaseId} not found`);
    this.name = 'CodebaseNotFoundError';
  }
}

export async function updateCodebase(
  target: Pick<Codebase, 'id' | 'name'>,
  data: UpdateCodebaseInput
): Promise<void> {
  if (data.default_cwd !== undefined) assertAbsoluteDefaultCwd(data.default_cwd, target.name);
  const dialect = getDialect();
  const updates: string[] = [];
  const values: (string | null)[] = [];
  let paramIndex = 1;

  for (const field of codebaseUpdateFields) {
    const value = data[field];
    if (value === undefined) continue;
    updates.push(`${field} = $${paramIndex++}`);
    values.push(value);
  }

  if (updates.length === 0) return;

  updates.push(`updated_at = ${dialect.now()}`);
  values.push(target.id);

  const result = await pool.query(
    `UPDATE remote_agent_codebases SET ${updates.join(', ')} WHERE id = $${paramIndex}`,
    values
  );
  if ((result.rowCount ?? 0) === 0) {
    throw new CodebaseNotFoundError(target.id);
  }
}

/** What a move changed besides the path. */
export interface MovedCodebase {
  /**
   * The recorded remote before and after, without credentials. Present only when the checkout's
   * had lost its SSH port.
   */
  remote?: { from: string; to: string };
}

/**
 * Move a project to another checkout path, keeping its ID, kind and history: the one write of
 * `default_cwd` for an operator's move (`projectMove`). It reads the raw row, so it also re-roots
 * a row an older version stored with a relative path. The project keeps its storage identity,
 * and a row that has none records it here; a row with no key of its own (a path such as `.`)
 * gets one no other project holds, so the repair never makes two projects share storage.
 * Refused, with nothing written, when the replacement would still move its worktrees. Where the
 * path lands and who holds it is the caller's decision (`decideLocalProject`).
 *
 * It also records the remote of the checkout at `defaultCwd` when that is the recorded one
 * without its SSH port (`dropsSshPort`), also when the path stays; refused, with nothing written,
 * when another project holds that remote. Any other difference between the two is left as it is.
 */
export async function moveCodebase(id: string, defaultCwd: string): Promise<MovedCodebase> {
  const registered = (await pool.query<Codebase>('SELECT * FROM remote_agent_codebases')).rows;
  const read = registered.find(row => row.id === id);
  if (!read) throw new CodebaseNotFoundError(id);
  assertAbsoluteDefaultCwd(defaultCwd, read.name);
  // These run git, read config and can start plugins, so they stay outside the transaction:
  // SQLite holds its write lock from BEGIN.
  if (read.default_cwd !== defaultCwd) {
    const moved = await projectLocationMove(
      { ...read, storage_key: storageKeyToRecord(read) },
      defaultCwd
    );
    if (moved) throw new CodebaseStorageIdentityChangeError(read.name, defaultCwd, moved);
  }
  const portless = await portlessRemote(read, defaultCwd, registered);
  const { from, remote } = await registrationTransaction(async (query, rows) => {
    const current = rows.find(row => row.id === id);
    if (!current) throw new CodebaseNotFoundError(id);
    const others = rows.filter(row => row.id !== id);
    const recorded = current.repository_url;
    // A rename may have changed the recorded remote since the read.
    const remote =
      portless && recorded !== null && dropsSshPort(recorded, portless.url)
        ? { from: recorded, to: portless.url }
        : null;
    if (remote) await portless?.assertFree(others);
    const change = { from: current.default_cwd, remote };
    if (current.default_cwd === defaultCwd && !remote) return change;
    const storageKey =
      storageKeyToRecord(current) ??
      freeStorageKey({ ...current, default_cwd: defaultCwd }, others);
    // COALESCE: an older binary's move takes no lock, so it may record an identity after the read.
    await query(
      `UPDATE remote_agent_codebases SET default_cwd = $1, repository_url = $2, storage_key = COALESCE(storage_key, $3), updated_at = ${getDialect().now()} WHERE id = $4`,
      [defaultCwd, remote?.to ?? recorded, storageKey, id]
    );
    return change;
  });
  if (from !== defaultCwd || remote)
    getLog().info(
      { codebaseId: id, from, to: defaultCwd, remoteRecorded: remote !== null },
      'db.codebase_moved'
    );
  if (!remote) return {};
  return {
    remote: { from: maskRemoteCredentials(remote.from), to: maskRemoteCredentials(remote.to) },
  };
}

/**
 * The checkout's remote when it is the recorded one without its SSH port, with the check that no
 * other project holds it. The identities it compares are read here, before the transaction, as
 * `insertCodebase` explains.
 */
async function portlessRemote(
  project: Codebase,
  cwd: string,
  registered: readonly Codebase[]
): Promise<{ url: string; assertFree: (others: readonly Codebase[]) => Promise<void> } | null> {
  const url = await remoteWithoutSshPort(project, cwd);
  if (url === null) return null;
  const remoteAliases = await installRemoteAliases(url);
  const known = await readRemoteIdentities(registered, remoteAliases);
  return {
    url,
    assertFree: async others => {
      const holder = await findRemoteOwner(others, url, remoteAliases, cwd, known);
      if (holder)
        throw new ProjectRemoteHeldError(project.name, maskRemoteCredentials(url), holder.name);
    },
  };
}

/** The storage identity registration would give `project` beside `others`. Its name is unchanged. */
function freeStorageKey(project: Codebase, others: readonly Codebase[]): string | null {
  const name = allocateProjectName(project, others);
  return storageKeyToRecord({ ...project, name, storage_key: null });
}

export class CodebaseNameTakenError extends Error {
  constructor(public codebaseName: string) {
    super(`A project named "${codebaseName}" is already registered`);
    this.name = 'CodebaseNameTakenError';
  }
}

/** A move refused because it would move the project's managed locations. */
export class CodebaseStorageIdentityChangeError extends Error {
  constructor(
    public codebaseName: string,
    defaultCwd: string,
    location: { from: string; to: string }
  ) {
    super(
      `Moving "${codebaseName}" to ${defaultCwd} would move its worktrees or Archon storage ` +
        `from ${location.from} to ${location.to}. Nothing was changed. A repo-local ` +
        '`worktree.path` in .archon/config.yaml keeps worktrees inside the checkout; ' +
        "use the same worktree location in both checkouts, such as Archon's default."
    );
    this.name = 'CodebaseStorageIdentityChangeError';
  }
}

export interface RenamedCodebase {
  project: Codebase;
  /** The checkout's git remotes that now point at the new repository. */
  remotes: string[];
}

/**
 * Change a project's name, and with `repository` the repository it follows after a rename or
 * transfer on its forge: the one operator write of both. The name is a label: storage,
 * worktrees and the project key follow the recorded storage identity, so nothing moves. A row
 * an older version wrote has none, so the one UPDATE records where it resolves today together
 * with the new name.
 *
 * Names are not UNIQUE in the schema, and `resolveProjectReference` refuses a
 * name two projects share rather than guess, so a name another project already
 * uses is refused here, compared by `toLowerCase()` as registration does. That
 * keeps every name a user can type resolvable. A project may
 * still change the case of its own name. The check reads every name inside the
 * transaction, after the PostgreSQL identity lock that registrations share, so
 * a concurrent rename or registration cannot claim the name between the check
 * and the UPDATE. SQLite holds its write lock from BEGIN.
 *
 * `repository` is a path on the recorded remote's host. The checkout's git remotes change
 * first, with the old address held under a remote of its own, then the UPDATE records the new
 * one, then the held remote goes. Stopped anywhere, the checkout still matches the recorded
 * remote, and the same call finishes it.
 */
export async function renameCodebase(
  id: string,
  name: string,
  repository?: string
): Promise<RenamedCodebase> {
  // Read before the transaction, as `insertCodebase` explains.
  const registered =
    repository === undefined
      ? undefined
      : (await pool.query<Codebase>('SELECT * FROM remote_agent_codebases')).rows;
  // `repository` is a path on the recorded remote's host, so that remote stands for both.
  const recorded = registered?.find(codebase => codebase.id === id)?.repository_url ?? null;
  const remoteAliases = registered ? await installRemoteAliases(recorded) : {};
  const knownIdentities = registered && (await readRemoteIdentities(registered, remoteAliases));
  const remotes = new Set<string>();
  let release = false;
  const previous = await registrationTransaction(async (query, rows) => {
    const row = rows.find(codebase => codebase.id === id);
    if (!row) throw new CodebaseNotFoundError(id);
    const current = validateCodebase(row);
    let repositoryUrl = current.repository_url;
    if (repository !== undefined) {
      const follow = readyFollow(
        await planProjectFollow(
          current,
          rows,
          { name, repository },
          remoteAliases,
          knownIdentities
        ),
        current,
        { name, repository }
      );
      // PostgreSQL can rerun this callback. The plan is made again from the checkout as it then
      // stands, so remotes already changed are not changed twice.
      for (const remote of await followInCheckout(current.default_cwd, follow)) remotes.add(remote);
      ({ repositoryUrl, release } = follow);
    } else if (projectNameHolder(rows, current, name)) throw new CodebaseNameTakenError(name);
    if (current.name === name && current.repository_url === repositoryUrl) return current;
    // COALESCE: a concurrent move may have recorded the same identity since the read.
    await query(
      `UPDATE remote_agent_codebases SET name = $1, repository_url = $2, storage_key = COALESCE(storage_key, $3), updated_at = ${getDialect().now()} WHERE id = $4`,
      [name, repositoryUrl, storageKeyToRecord(current), id]
    );
    return current;
  });
  if (release) await releaseFollowed(id, previous.default_cwd);
  const project = await getCodebase(id);
  if (!project) throw new CodebaseNotFoundError(id);
  if (previous.name !== name || repository !== undefined)
    getLog().info(
      { codebaseId: id, from: previous.name, to: name, repository, remotes: [...remotes] },
      'db.codebase_renamed'
    );
  return { project, remotes: [...remotes] };
}

function readyFollow(
  follow: ProjectFollow,
  { name: project }: Codebase,
  { name, repository }: { name: string; repository: string }
): Extract<ProjectFollow, { kind: 'ready' }> {
  if (follow.kind === 'ready') return follow;
  if (follow.kind === 'refused') throw new ProjectFollowRefusedError(follow.reason);
  throw follow.holds === 'name'
    ? new CodebaseNameTakenError(name)
    : new ProjectRemoteHeldError(project, repository, follow.by.name);
}

/** The follow is recorded by now, so a remote that cannot be removed is reported, not thrown. */
async function releaseFollowed(id: string, cwd: string): Promise<void> {
  try {
    await releasePreviousRemote(cwd);
  } catch (error) {
    getLog().warn(
      {
        err: error,
        codebaseId: id,
        path: cwd,
        fix: `Run the same command again, or remove the git remote ${PREVIOUS_REMOTE}.`,
      },
      'db.codebase_follow_cleanup_failed'
    );
    tellOperator(
      `The project follows its repository now, but the old remote could not be removed: ${(error as Error).message}. Run the same command again, or remove the git remote ${PREVIOUS_REMOTE} in ${cwd}.`
    );
  }
}

/**
 * Every row as stored, for finding a project. It includes a row whose stored path cannot be
 * used, so one such project never stops a lookup of another. Before using a row's `default_cwd`,
 * read the row with `getCodebase` or check it with `assertAbsoluteDefaultCwd`.
 */
export async function listCodebaseClaims(): Promise<readonly Codebase[]> {
  const result = await pool.query<Codebase>(
    'SELECT * FROM remote_agent_codebases ORDER BY name ASC'
  );
  return result.rows;
}

/**
 * Delete a project row. Refuses while any container or worktree environment of it is
 * active: their cleanup (deleteProject) comes first, so no checkout is left with nothing
 * pointing at it.
 */
export async function deleteCodebase(id: string): Promise<void> {
  getLog().debug({ codebaseId: id }, 'db.codebase_delete_cascade_started');
  await getDatabase().withTransaction(async query => {
    // PostgreSQL FK inserts take a key-share lock on the parent. FOR UPDATE
    // serializes registration with deletion; SQLite holds its write lock from BEGIN.
    await query(
      'SELECT id FROM remote_agent_codebases WHERE id = $1' +
        (getDatabaseType() === 'postgresql' ? ' FOR UPDATE' : ''),
      [id]
    );
    const containers = await query<{ id: string }>(
      `SELECT e.id FROM remote_agent_isolation_environments e
       WHERE e.codebase_id = $1 AND ${ACTIVE_CONTAINER_ENVIRONMENT_PREDICATE}
       ORDER BY e.id`,
      [id]
    );
    if (containers.rows.length > 0) {
      throw new ActiveContainerEnvironmentsError(containers.rows.map(env => env.id));
    }
    const worktrees = await query<{ id: string }>(
      `SELECT id FROM remote_agent_isolation_environments
       WHERE codebase_id = $1 AND provider = 'worktree' AND status = 'active'
       ORDER BY id`,
      [id]
    );
    if (worktrees.rows.length > 0) {
      throw new ActiveWorktreeEnvironmentsError(worktrees.rows.map(env => env.id));
    }
    await query('UPDATE remote_agent_sessions SET codebase_id = NULL WHERE codebase_id = $1', [id]);
    await query('UPDATE remote_agent_conversations SET codebase_id = NULL WHERE codebase_id = $1', [
      id,
    ]);
    await query('DELETE FROM remote_agent_codebases WHERE id = $1', [id]);
  });
  getLog().info({ codebaseId: id }, 'db.codebase_delete_completed');
}

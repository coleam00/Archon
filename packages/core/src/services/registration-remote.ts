import { tellOperator } from '@archon/paths/operator-warning';
import { existsSync, type Stats } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { execFileAsync, getDefaultRemote, isWorktreePath, toRepoPath } from '@archon/git';
import { createLogger, getManagedSourcePath, type ProjectCheckoutIdentity } from '@archon/paths';
import { managedCheckoutPath } from '@archon/paths/archon-paths';
import { shellWord } from '@archon/paths/shell-word';
import { loadRepoConfig } from '../config/config-loader';
import { operatorDeclarations } from '../operations/operator-declarations';
import { quoteCommandArg } from '../utils/command-args';
import { isSameDefaultCwd, moveProjectRemedy } from '../utils/codebase-path';
import type { Codebase } from '../schemas/codebase';
import {
  remoteIdentity,
  resolveRegistrationUrl,
  storageRoot,
  type NewProject,
  type ProjectIdentity,
  type RemoteAliases,
} from './project-registration-identity';

export class ProjectRegistrationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ProjectRegistrationError';
  }
}

export async function registrationRemotes(path: string): Promise<{
  selected: string | null;
  names: string[];
}> {
  const config = await loadRepoConfig(path).catch((error: unknown) => {
    throw new ProjectRegistrationError(
      `Cannot read registration config at ${path}/.archon/config.yaml: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  });
  const selected = config.worktree?.remote ?? (await getDefaultRemote(toRepoPath(path)));
  return { selected: selected ?? null, names: await remoteNames(path) };
}

async function remoteNames(path: string): Promise<string[]> {
  const { stdout } = await execFileAsync('git', ['-C', path, 'remote']);
  return stdout
    .split(/\r?\n/)
    .map(name => name.trim())
    .filter(Boolean);
}

export async function effectiveRegistrationUrl(
  path: string,
  remote: string
): Promise<string | null> {
  const { stdout } = await execFileAsync('git', ['-C', path, 'remote', 'get-url', remote]);
  return stdout.trim() ? resolveRegistrationUrl(stdout.trim(), path) : null;
}

/** `remoteUrl` as git reaches it from the checkout at `path`, after its `insteadOf` rewrites. */
export async function expandRegistrationUrl(
  path: string,
  remoteUrl: string,
  names?: readonly string[]
): Promise<string> {
  names ??= await remoteNames(path);
  // A command-local remote preserves rewrite spelling without letting Git
  // interpret a relative URL as an existing remote's name.
  let expansionRemote = 'archon-ownership';
  while (names.includes(expansionRemote)) expansionRemote += '-';
  const { stdout } = await execFileAsync('git', [
    '-C',
    path,
    '-c',
    `remote.${expansionRemote}.url=${remoteUrl.trim()}`,
    'ls-remote',
    '--get-url',
    '--',
    expansionRemote,
  ]);
  return stdout.trim();
}

/** The repair a refusal over a saved checkout offers when it does not know the project. */
const RESTORE_OR_MOVE = `Restore its original checkout, or set its path explicitly: ${moveProjectRemedy()}.`;

/**
 * A saved checkout belongs to a repository when any of its remotes points there.
 * Registration stores the URL of the remote worktree.remote selects at that
 * time. A project registered earlier, or under another selection, still owns a
 * checkout whose config now selects a different remote, so any remote with the
 * routed identity proves ownership. A registered path may be a subdirectory
 * of its checkout; `requireRoot` refuses one for paths that must be a clone root.
 */
export async function assertCheckoutRemote(
  path: string,
  remoteUrl: string,
  remoteAliases: RemoteAliases,
  requireRoot = false
): Promise<void> {
  try {
    if (requireRoot) {
      // Git would otherwise read the remotes of a checkout that encloses path.
      const { stdout } = await execFileAsync('git', ['-C', path, 'rev-parse', '--show-prefix']);
      if (stdout.trim()) throw new Error(`${path} is not the root of a Git checkout.`);
    }
    if (!(await checkoutHasRemote(path, remoteUrl, remoteAliases)))
      throw new Error('No checkout remote matches the registered repository.');
  } catch (error) {
    throw new ProjectRegistrationError(
      `Cannot verify checkout ownership at ${path}. ${RESTORE_OR_MOVE}`,
      { cause: error }
    );
  }
}

/**
 * Whether any remote of the checkout at `path` points at `remoteUrl`, compared by
 * `remoteIdentity` (the rule {@link assertCheckoutRemote} holds). Throws when Git cannot
 * read the checkout's remotes.
 */
export async function checkoutHasRemote(
  path: string,
  remoteUrl: string,
  remoteAliases: RemoteAliases
): Promise<boolean> {
  const expected = await remoteIdentity(remoteUrl, remoteAliases, path);
  const names = await remoteNames(path);
  const observed = new Set<string>();
  for (const name of names) {
    const url = (await execFileAsync('git', ['-C', path, 'remote', 'get-url', name])).stdout.trim();
    if (!url) continue;
    const identity = await remoteIdentity(resolveRegistrationUrl(url, path), remoteAliases, path);
    if (identity === expected) return true;
    observed.add(identity);
  }
  if (observed.size === 0) return false;
  // Registrations save either requested or already-expanded URLs, so direct
  // matches take precedence over applying another rewrite.
  const expanded = await expandRegistrationUrl(path, remoteUrl, names);
  return expanded !== '' && observed.has(await remoteIdentity(expanded, remoteAliases, path));
}

/**
 * Why `repo` is not the repository of a binding's launch checkout at `cwd`, or undefined when
 * one of its remotes points there, also through an address its forge declares as an alias
 * (`remoteAliases`): any remote counts, so a fork clone whose bindings pin its upstream keeps
 * matching.
 */
export async function foreignRepo(
  cwd: string,
  repo: { host: string; path: string },
  remoteAliases: RemoteAliases
): Promise<string | undefined> {
  const named = `${repo.host}/${repo.path}`;
  try {
    if (await checkoutHasRemote(cwd, `https://${named}`, remoteAliases)) return undefined;
    return `no remote of launch.cwd '${cwd}' points at ${named}`;
  } catch (error) {
    return `the remotes of launch.cwd '${cwd}' cannot be read: ${(error as Error).message}`;
  }
}

/**
 * Whether the checkout at `cwd` has moved from the repository `former` to `current`, both as
 * `<host>/<path>`: a remote points at `current` and none at `former` any more, or both name one
 * repository. A rename that was interrupted keeps a remote at the old address, and a checkout
 * with remotes for both works for both, so neither has moved. Throws when Git cannot read the
 * checkout's remotes.
 */
export async function checkoutMovedFrom(
  cwd: string,
  former: string,
  current: string,
  remoteAliases: RemoteAliases
): Promise<boolean> {
  const [from, to] = [`https://${former}`, `https://${current}`];
  if (!(await checkoutHasRemote(cwd, to, remoteAliases))) return false;
  if (!(await checkoutHasRemote(cwd, from, remoteAliases))) return true;
  return (
    (await remoteIdentity(from, remoteAliases, cwd)) ===
    (await remoteIdentity(to, remoteAliases, cwd))
  );
}

/**
 * Verify a project's saved checkout with {@link assertCheckoutRemote}. A path
 * confirmed missing has nothing to verify, nor has the empty managed source/
 * that project setup creates before the first clone (or a failed clone leaves
 * behind). A non-empty managed source must be its own clone. A path that cannot
 * be inspected has unknown ownership and is refused.
 */
export async function assertSavedCheckoutRemote(
  path: string,
  remoteUrl: string,
  managedSource: string | null,
  remoteAliases: RemoteAliases
): Promise<void> {
  const isManagedSource = managedSource !== null && resolve(path) === resolve(managedSource);
  const checkout = isManagedSource ? resolve(path) : path;
  let state: SavedCheckoutState;
  try {
    state = await savedCheckoutState(checkout, managedSource);
  } catch (error) {
    throw new ProjectRegistrationError(
      `Cannot verify checkout ownership at ${path}. ${RESTORE_OR_MOVE}`,
      { cause: error }
    );
  }
  if (state === 'present')
    await assertCheckoutRemote(checkout, remoteUrl, remoteAliases, isManagedSource);
}

/** `empty` is the managed source/ project setup creates before the first clone. */
export type SavedCheckoutState = 'missing' | 'empty' | 'present';

/** What stands at a project's saved checkout path. Throws when the path cannot be inspected. */
export async function savedCheckoutState(
  path: string,
  managedSource: string | null
): Promise<SavedCheckoutState> {
  if (!(await inspectPath(path))) return 'missing';
  const managed = managedSource !== null && resolve(path) === resolve(managedSource);
  return managed && (await readdir(path)).length === 0 ? 'empty' : 'present';
}

/**
 * True when a registered checkout cannot be found at its path (ENOENT). A deleted checkout
 * and one on a volume that is not mounted look the same, so the refusal it leads to names
 * both. Any other inspection failure (permissions, ENOTDIR) answers false: such a checkout
 * is treated as live.
 */
export async function isCheckoutMissing(path: string): Promise<boolean> {
  return (await inspectPath(path).catch(() => undefined)) === null;
}

/** Null only when the path is confirmed absent; any other inspection failure throws. */
async function inspectPath(path: string): Promise<Stats | null> {
  try {
    return await stat(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * The checkout forge events use for a saved project. A saved path that is a
 * worktree, or a worktrees/ path whose checkout is gone, is stale: the
 * project's managed source replaces it once that source proves ownership.
 * Managed spellings are normalized. Callers persist a returned path that
 * differs from the saved one.
 */
export async function resolveSavedCheckout(
  project: ProjectCheckoutIdentity,
  remoteUrl: string,
  remoteAliases: RemoteAliases
): Promise<string> {
  const managedCheckout = managedCheckoutPath(project);
  if (managedCheckout !== null) {
    await assertSavedCheckoutRemote(managedCheckout, remoteUrl, managedCheckout, remoteAliases);
    return managedCheckout;
  }
  const managedSource = getManagedSourcePath(project);
  const saved = project.default_cwd;
  const stale =
    (await isWorktreePath(saved)) ||
    (/[\\/]worktrees[\\/]/.test(saved) && !existsSync(join(saved, '.git')));
  if (!stale) {
    await assertSavedCheckoutRemote(saved, remoteUrl, managedSource, remoteAliases);
    return saved;
  }
  if (!managedSource) {
    throw new ProjectRegistrationError(
      `Cannot safely repair checkout for project "${project.name}" at ${saved}. ` +
        `Restore its original checkout, or set its path explicitly: ${moveProjectRemedy(project.name)}.`
    );
  }
  await assertSavedCheckoutRemote(managedSource, remoteUrl, managedSource, remoteAliases);
  return managedSource;
}

async function readableRemoteIdentity(
  project: NewProject,
  remoteAliases: RemoteAliases
): Promise<string | null> {
  if (project.kind === 'folder') return null;
  try {
    // Older chat registrations omitted repository_url even for remote-backed repos. Git
    // would resolve a relative stored path against this process's directory instead.
    let url = project.repository_url;
    if (!url && isAbsolute(project.default_cwd)) {
      // A checkout with several remotes and none selected registers without a URL
      // and owns none of them: matching every remote would reroute forge events.
      const { selected } = await registrationRemotes(project.default_cwd);
      url = selected ? await effectiveRegistrationUrl(project.default_cwd, selected) : null;
    }
    return url ? await remoteIdentity(url, remoteAliases, project.default_cwd) : null;
  } catch (error) {
    // An unreadable checkout has unknown ownership; it must not veto other projects.
    // The operator repairs or removes the registration, so it stays a warning, as one
    // short line: the full error and its stack repeated for every stale project.
    createLogger('registration.remote').warn(
      {
        project: project.name,
        path: project.default_cwd,
        reason: (error instanceof Error ? error.message : String(error)).split('\n', 1)[0],
        fix: `Restore the checkout, or move the project: ${moveProjectRemedy(project.name)}.`,
      },
      'registration.lookup_legacy_unavailable'
    );
    tellOperator(
      `The remote of project '${project.name}' at ${project.default_cwd} could not be read: ${(error instanceof Error ? error.message : String(error)).split('\n', 1)[0]}. Restore the checkout, or move the project: ${moveProjectRemedy(project.name)}.`
    );
    return null;
  }
}

type RemoteOwnerCandidate = ProjectIdentity & Pick<Codebase, 'id' | 'created_at'>;

/** Remote identities already read for registered projects; see {@link readRemoteIdentities}. */
export type RemoteIdentities = ReadonlyMap<string, string | null>;
export type RemoteIdentityReader = (
  project: NewProject,
  remoteAliases: RemoteAliases
) => Promise<string | null>;

/** Every stored field an identity derives from, so a row changed after its read is read again. */
function identityKey(project: RemoteOwnerCandidate): string {
  return JSON.stringify([
    project.id,
    project.kind,
    project.repository_url ?? null,
    project.default_cwd,
  ]);
}

// Most reads are one git subprocess; an install with hundreds of projects waits on them serially.
const IDENTITY_READ_CONCURRENCY = 8;

/**
 * The remote identity of each registered project, read once per project. Rows found in
 * `known`, which must have been read under the same `remoteAliases`, are not read again.
 */
export async function readRemoteIdentities(
  registered: readonly RemoteOwnerCandidate[],
  remoteAliases: RemoteAliases,
  known: RemoteIdentities = new Map(),
  read: RemoteIdentityReader = readableRemoteIdentity
): Promise<RemoteIdentities> {
  const identities = new Map<string, string | null>();
  let next = 0;
  const readNext = async (): Promise<void> => {
    while (next < registered.length) {
      const project = registered[next++];
      const key = identityKey(project);
      const identity = known.get(key);
      identities.set(key, identity === undefined ? await read(project, remoteAliases) : identity);
    }
  };
  await Promise.all(Array.from({ length: IDENTITY_READ_CONCURRENCY }, readNext));
  return identities;
}

/**
 * The project that owns a remote. Older binaries could register one remote
 * several times; those rows keep routing to the oldest one, and registration
 * refuses the remote as owned by it.
 */
export async function findRemoteOwner<T extends RemoteOwnerCandidate>(
  registered: readonly T[],
  remoteUrl: string,
  remoteAliases: RemoteAliases,
  cwd = process.cwd(),
  known?: RemoteIdentities
): Promise<T | null> {
  const identity = await remoteIdentity(remoteUrl, remoteAliases, cwd);
  return remoteIdentityOwner(registered, identity, remoteAliases, known);
}

/** Orders projects that share a remote, its owner first: the oldest row. */
function compareRemoteClaims(
  a: Pick<Codebase, 'created_at'>,
  b: Pick<Codebase, 'created_at'>
): number {
  return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
}

/**
 * The registered projects of each remote identity, its owner first. Everything that picks one
 * project for a remote reads this. A project without an identity owns no remote.
 */
function claimsByRemote<T extends RemoteOwnerCandidate>(
  registered: readonly T[],
  identities: RemoteIdentities
): ReadonlyMap<string, readonly T[]> {
  const claims = new Map<string, T[]>();
  for (const project of [...registered].sort(compareRemoteClaims)) {
    const identity = identities.get(identityKey(project));
    if (!identity) continue;
    const sharing = claims.get(identity);
    if (sharing) sharing.push(project);
    else claims.set(identity, [project]);
  }
  return claims;
}

/**
 * The project that owns the remote of each registered project, by project ID, for the projects
 * where that is another one. `identities` are theirs, from {@link readRemoteIdentities}.
 */
export function remoteOwners<T extends RemoteOwnerCandidate>(
  registered: readonly T[],
  identities: RemoteIdentities
): ReadonlyMap<string, T> {
  const owners = new Map<string, T>();
  for (const [owner, ...others] of claimsByRemote(registered, identities).values())
    for (const other of others) owners.set(other.id, owner);
  return owners;
}

async function remoteIdentityOwner<T extends RemoteOwnerCandidate>(
  registered: readonly T[],
  identity: string,
  remoteAliases: RemoteAliases,
  known?: RemoteIdentities,
  read?: RemoteIdentityReader
): Promise<T | null> {
  const identities = await readRemoteIdentities(registered, remoteAliases, known, read);
  const owners = claimsByRemote(registered, identities).get(identity) ?? [];
  if (owners.length > 1) {
    createLogger('registration.remote').warn(
      { owners: owners.map(project => ({ name: project.name, path: project.default_cwd })) },
      'registration.remote_duplicate_owners'
    );
    tellOperator(
      `Several projects are registered for one remote, and '${owners[0]?.name ?? ''}' is used: ${owners.map(project => `${project.name} (${project.default_cwd})`).join(', ')}.`
    );
  }
  return owners[0] ?? null;
}

/**
 * The refusal of a checkout whose remote `owner` already holds, with the way out. `missing`
 * is {@link isCheckoutMissing} for the owner's checkout. A missing owner may be on a volume
 * that is not mounted, a linked worktree an older version stored, or another project that
 * shares one of this checkout's remotes (a fork's upstream), so its refusal names every
 * repair. Moving and removing a project need the SQL store; restoring the checkout is the
 * repair the file store has.
 */
export function remoteOwnedError(
  owner: Codebase,
  registeredPath: string,
  missing: boolean
): ProjectRegistrationError {
  if (missing) {
    const remove = operatorDeclarations.projectRemove;
    return new ProjectRegistrationError(
      // The removal command stands on its own line so it pastes without sentence punctuation.
      `Project "${owner.name}" is registered at ${owner.default_cwd}, which cannot be found.\n` +
        'If it is on a volume that is not mounted, mount it and retry.\n' +
        `If this checkout is that project moved, move it here with ${moveProjectRemedy(owner.name, registeredPath)}.\n` +
        'If it is a different project (for example the upstream of a fork), remove the ' +
        `registration with ${remove.name} with project ${quoteCommandArg(owner.name)}, ` +
        'then register again. On the CLI:\n' +
        `  archon ${remove.cli.command.join(' ')} --project ${shellWord(owner.name)}\n` +
        'A CLI install that uses the file store can do neither: restore a checkout of ' +
        `that project at ${owner.default_cwd} instead.`
    );
  }
  return new ProjectRegistrationError(
    `Project "${owner.name}" is already registered at ${owner.default_cwd}, ` +
      `a different clone of the same remote than ${registeredPath}. Two clones of one remote ` +
      'cannot be separate projects: use worktrees for parallel checkouts (`git worktree add` ' +
      `from ${owner.default_cwd}, or run workflows with --branch). If this checkout ` +
      `replaces the registered one, move the project to it with ${moveProjectRemedy(owner.name, registeredPath)}.`
  );
}

export async function assertProjectRegistrationAvailable(
  project: NewProject,
  registered: readonly RemoteOwnerCandidate[],
  remoteAliases: RemoteAliases,
  known?: RemoteIdentities,
  read?: RemoteIdentityReader
): Promise<void> {
  // Two rows at one checkout split a project. Checked first so a caller that raced another
  // registration of the same checkout gets this refusal, which registration turns into the
  // existing project, and never the remote or storage refusal meant for a different project.
  // A clone's path comes from its name, so a row there that holds another remote is a
  // different project that took the name, which the storage refusal below answers.
  const sameCheckout = registered.find(existing =>
    isSameDefaultCwd(existing.default_cwd, project.default_cwd)
  );
  if (
    sameCheckout &&
    (!project.repository_url ||
      (await remoteIdentityOwner(
        [sameCheckout],
        await remoteIdentity(project.repository_url, remoteAliases, project.default_cwd),
        remoteAliases,
        known,
        read
      )))
  ) {
    throw new ProjectRegistrationError(
      `The checkout ${sameCheckout.default_cwd} is already registered as project ` +
        `"${sameCheckout.name}". Use that project; it does not need registering again.`
    );
  }
  const identity =
    project.kind === 'folder'
      ? null
      : project.repository_url
        ? await remoteIdentity(project.repository_url, remoteAliases, project.default_cwd)
        : await readableRemoteIdentity(project, remoteAliases);
  if (identity) {
    const existing = await remoteIdentityOwner(registered, identity, remoteAliases, known, read);
    if (existing) {
      throw new ProjectRegistrationError(
        `Project "${existing.name}" is already registered at ${existing.default_cwd}. ` +
          'Two clones of one remote cannot be separate projects; use worktrees for parallel checkouts.'
      );
    }
  }
  const name = project.name.toLowerCase();
  const root = storageRoot({ ...project, storage_key: null }).toLowerCase();
  const conflict = registered.find(
    existing =>
      existing === sameCheckout ||
      existing.name.toLowerCase() === name ||
      storageRoot(existing).toLowerCase() === root
  );
  if (conflict) {
    throw new ProjectRegistrationError(
      `Project storage for "${project.name}" is already owned by "${conflict.name}" at ${conflict.default_cwd}. ` +
        'That is a different project, and this one is not registered. Register it again to get a free name.'
    );
  }
}

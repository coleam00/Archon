/**
 * When a project's recorded remote may change. Following a repository that was renamed or
 * transferred on its forge: which project may take the new name and repository, which of its
 * checkout's git remotes change with it, and those changes. `renameCodebase` performs a follow;
 * `archon doctor` only plans one, to say what the rename would do. And a checkout's remote that
 * is the recorded one without its SSH port, which `moveCodebase` records.
 */
import {
  holdPreviousRemote,
  listRemoteUrls,
  PREVIOUS_REMOTE,
  previousRemote,
  replaceRemoteUrl,
} from '@archon/git/remote-urls';
import { getManagedSourcePath } from '@archon/paths';
import {
  maskRemoteCredentials,
  parseGitRemote,
  withRepository,
  type GitRemote,
} from '@archon/paths/git-remote';
import type { Codebase } from '../schemas/codebase';
import { assertAbsoluteDefaultCwd, missingCheckoutMessage } from '../utils/codebase-path';
import { remoteIdentity, type RemoteAliases } from './project-registration-identity';
import {
  assertSavedCheckoutRemote,
  effectiveRegistrationUrl,
  expandRegistrationUrl,
  findRemoteOwner,
  ProjectRegistrationError,
  registrationRemotes,
  savedCheckoutState,
  type RemoteIdentities,
} from './registration-remote';

/** One URL of one git config key (`remote.<name>.url` or `.pushurl`) to replace. */
interface RemoteEdit {
  key: string;
  from: string;
  to: string;
}

export type ProjectFollow =
  | {
      kind: 'ready';
      /** The recorded remote as it is, and the one the project gets. */
      recorded: string;
      repositoryUrl: string;
      edits: readonly RemoteEdit[];
      /** Whether {@link PREVIOUS_REMOTE} is to be removed once `repositoryUrl` is recorded. */
      release: boolean;
    }
  | { kind: 'blocked'; by: Codebase; holds: 'name' | 'remote' }
  | { kind: 'refused'; reason: string };

/** A follow refused because another project already holds the repository it leads to. */
export class ProjectRemoteHeldError extends Error {
  constructor(name: string, repository: string, holder: string) {
    super(
      `Project "${holder}" already holds the repository ${repository}, so "${name}" was not changed. ` +
        'Two projects cannot share one repository.'
    );
    this.name = 'ProjectRemoteHeldError';
  }
}

/** A follow the project or its checkout does not allow; nothing was changed. */
export class ProjectFollowRefusedError extends Error {
  constructor(reason: string) {
    super(`${reason} Nothing was changed.`);
    this.name = 'ProjectFollowRefusedError';
  }
}

/**
 * Another project that keeps `project` from being called `name`, compared as registration does.
 * The name it already has is never refused, though older versions let two projects share one.
 */
export function projectNameHolder<T extends Pick<Codebase, 'id' | 'name'>>(
  registered: readonly T[],
  project: Pick<Codebase, 'id' | 'name'>,
  name: string
): T | undefined {
  if (project.name === name) return undefined;
  const requested = name.toLowerCase();
  return registered.find(
    other => other.id !== project.id && other.name.toLowerCase() === requested
  );
}

/**
 * What it takes for `project` to be called `name` and to follow its repository to
 * `repository`, a path on the same forge host. Reads only. `known` holds identities already
 * read for `registered`.
 */
export async function planProjectFollow(
  project: Codebase,
  registered: readonly Codebase[],
  { name, repository }: { name: string; repository: string },
  remoteAliases: RemoteAliases,
  known?: RemoteIdentities
): Promise<ProjectFollow> {
  if (project.kind === 'folder')
    return refused(`"${project.name}" is a folder project, which follows no repository.`);
  const recorded = project.repository_url;
  if (!recorded)
    return refused(
      `"${project.name}" has no recorded remote. Its repository is the one its checkout's git remote names.`
    );
  const { default_cwd: cwd } = project;
  assertAbsoluteDefaultCwd(cwd, project.name);
  const requested = withRepository(recorded, repository);
  if (requested === null)
    return refused(
      `The recorded remote ${maskRemoteCredentials(recorded)} cannot be pointed at "${repository}". Give the repository as its path on that host, such as owner/repo.`
    );
  const named = projectNameHolder(registered, project, name);
  if (named) return { kind: 'blocked', by: named, holds: 'name' };
  const others = registered.filter(other => other.id !== project.id);
  const owner = await findRemoteOwner(others, requested, remoteAliases, cwd, known);
  if (owner) return { kind: 'blocked', by: owner, holds: 'remote' };
  return planInCheckout(project, recorded, requested, repository, remoteAliases);
}

const refused = (reason: string): ProjectFollow => ({ kind: 'refused', reason });

/** The part of {@link planProjectFollow} that the project's own checkout decides. */
async function planInCheckout(
  project: Codebase,
  recorded: string,
  requested: string,
  repository: string,
  remoteAliases: RemoteAliases
): Promise<ProjectFollow> {
  const { default_cwd: cwd } = project;
  // A repeated command finds the remote it already recorded, and has only clean-up left.
  const followed =
    (await remoteIdentity(recorded, remoteAliases, cwd)) ===
    (await remoteIdentity(requested, remoteAliases, cwd));
  const repositoryUrl = followed ? recorded : requested;
  const managedSource = getManagedSourcePath(project);
  const state = await savedCheckoutState(cwd, managedSource);
  // Its remotes would no longer match when it comes back.
  if (state === 'missing') return refused(missingCheckoutMessage(project.name, cwd));
  if (state === 'empty')
    return { kind: 'ready', recorded, repositoryUrl, edits: [], release: false };

  const notRecorded = await ownershipRefusal(cwd, recorded, managedSource, remoteAliases);
  const notRequested = followed
    ? notRecorded
    : await ownershipRefusal(cwd, repositoryUrl, managedSource, remoteAliases);
  if (notRecorded !== undefined && notRequested !== undefined) return refused(notRecorded);
  const previous = await previousRemote(cwd);
  const held = previous === 'held';
  if (followed) return { kind: 'ready', recorded, repositoryUrl, edits: [], release: held };

  const { edits, astray } = await remoteEdits(
    cwd,
    recorded,
    repositoryUrl,
    repository,
    remoteAliases
  );
  if (astray !== undefined)
    return refused(
      `${astray} in ${cwd} would not lead to ${repository} with its repository path replaced. Write that URL out in full, without a git insteadOf shorthand and still naming the old repository, then run the command again.`
    );
  if (notRequested !== undefined && !edits.some(({ key }) => key.endsWith('.url')))
    return refused(
      `The git remote of ${cwd} that points at ${maskRemoteCredentials(recorded)} is not in that checkout's own git config. Add a git remote for the new repository there, then run the command again.`
    );
  if (edits.length > 0 && previous === 'operator')
    return refused(
      `${cwd} has a git remote named ${PREVIOUS_REMOTE}, a name Archon needs while it changes the others. Rename that remote, then run the command again.`
    );
  return { kind: 'ready', recorded, repositoryUrl, edits, release: held || edits.length > 0 };
}

/** Why the checkout does not belong to the repository at `url`, or undefined when it does. */
async function ownershipRefusal(
  cwd: string,
  url: string,
  managedSource: string | null,
  remoteAliases: RemoteAliases
): Promise<string | undefined> {
  try {
    await assertSavedCheckoutRemote(cwd, url, managedSource, remoteAliases);
    return undefined;
  } catch (error) {
    if (error instanceof ProjectRegistrationError) return error.message;
    throw error;
  }
}

/**
 * The URLs in the checkout's git config that point at `recorded`, as written or as git expands
 * them, each with its repository path replaced. `astray` is the first key whose new URL would
 * not lead to `requested`, as when an `insteadOf` rewrite supplies part of the path.
 */
async function remoteEdits(
  cwd: string,
  recorded: string,
  requested: string,
  repository: string,
  remoteAliases: RemoteAliases
): Promise<{ edits: RemoteEdit[]; astray?: string }> {
  const identities = async (url: string): Promise<string[]> => [
    await remoteIdentity(url, remoteAliases, cwd),
    await remoteIdentity(await expandRegistrationUrl(cwd, url), remoteAliases, cwd),
  ];
  const old = await identities(recorded);
  const current = await identities(requested);
  const edits: RemoteEdit[] = [];
  for (const [key, urls] of await listRemoteUrls(cwd)) {
    if (key.startsWith(`remote.${PREVIOUS_REMOTE}.`)) continue;
    for (const from of new Set(urls)) {
      if (!(await identities(from)).some(identity => old.includes(identity))) continue;
      const to = withRepository(from, repository);
      const [, reached] = to === null ? [] : await identities(to);
      if (to === null || !current.includes(reached)) return { edits, astray: key };
      edits.push({ key, from, to });
    }
  }
  return { edits };
}

/**
 * Point the checkout's remotes at the new repository, before the recorded remote changes.
 * The recorded one is held under {@link PREVIOUS_REMOTE} first, so the checkout has a remote
 * that matches it whenever this stops. The caller releases it once the new remote is recorded.
 * Returns the names of the remotes it changed.
 */
export async function followInCheckout(
  cwd: string,
  { recorded, edits }: Pick<Extract<ProjectFollow, { kind: 'ready' }>, 'recorded' | 'edits'>
): Promise<string[]> {
  if (edits.length === 0) return [];
  await holdPreviousRemote(cwd, recorded);
  for (const { key, from, to } of edits) await replaceRemoteUrl(cwd, key, from, to);
  return edits.map(({ key }) => key.slice('remote.'.length, key.lastIndexOf('.')));
}

/**
 * Whether `observed` is the recorded remote without its SSH port: the same host and repository
 * path over SSH, where the operator moved the port to their SSH config. The login is not compared,
 * as `remoteIdentity` does not.
 */
export function dropsSshPort(recorded: string, observed: string): boolean {
  const from = portedSshRemote(recorded);
  const to = parseGitRemote(observed);
  return (
    from !== undefined &&
    to.kind === 'git' &&
    (to.remote.form === 'ssh' || to.remote.form === 'scp') &&
    to.remote.port === undefined &&
    to.remote.host === from.host &&
    to.remote.repository === from.repository
  );
}

function portedSshRemote(url: string): GitRemote | undefined {
  const parsed = parseGitRemote(url);
  return parsed.kind === 'git' && parsed.remote.form === 'ssh' && parsed.remote.port !== undefined
    ? parsed.remote
    : undefined;
}

/**
 * The remote of the checkout at `cwd` when it is `project`'s recorded one without its SSH port,
 * else null. Git is read only for a project whose recorded remote has such a port.
 */
export async function remoteWithoutSshPort(
  { kind, repository_url: recorded }: Pick<Codebase, 'kind' | 'repository_url'>,
  cwd: string
): Promise<string | null> {
  if (kind !== 'repo' || recorded === null || !portedSshRemote(recorded)) return null;
  try {
    const { selected } = await registrationRemotes(cwd);
    const observed = selected === null ? null : await effectiveRegistrationUrl(cwd, selected);
    return observed !== null && dropsSshPort(recorded, observed) ? observed : null;
  } catch (error) {
    if (error instanceof ProjectRegistrationError) throw error;
    throw new ProjectRegistrationError(
      `Cannot read the git remote of the checkout at ${cwd}, so nothing was changed.`,
      { cause: error }
    );
  }
}

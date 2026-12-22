/**
 * Standalone repository clone/register logic.
 * Extracted from command-handler.ts for reuse by REST endpoints.
 */
import {
  codebaseSourceSchema,
  type CodebaseSource,
  type ProjectBaseBranchInspection,
} from '../schemas/codebase';
import { access, rm, stat } from 'fs/promises';
import { join, basename, dirname, isAbsolute, resolve } from 'path';
import type { IWorkflowHostStore } from '../workflows/host-store';
import type { Codebase } from '../types';
import {
  cloneRepository as cloneGitRepository,
  execFileAsync,
  addSafeDirectory,
  toRepoPath,
  validateCloneUrl,
  type CloneCredentials,
  githubTokenCredentials,
  findRepoRoot,
  resolveGitHubHost,
  trustRegisteredPath,
  inspectRemoteBranch,
  inspectRemoteDefaultBranch,
  localBranchExists,
  toBranchName,
  validateBranchName,
  ConfiguredBaseBranchNotFoundError,
  InvalidBaseBranchError,
} from '@archon/git';
import {
  ProjectRegistrationError,
  assertCheckoutRemote,
  assertSavedCheckoutRemote,
  findRemoteOwner,
  effectiveRegistrationUrl,
  isCheckoutMissing,
  registrationRemotes,
  remoteOwnedError,
} from '../services/registration-remote';
export { ProjectRegistrationError } from '../services/registration-remote';

import {
  findCodebaseForCheckoutPath,
  repositoryRegistrationPath,
} from '../services/codebase-checkout-resolver';
import { assertAbsoluteDefaultCwd, missingCheckoutMessage } from '../utils/codebase-path';
import {
  allocateProjectName,
  type ProjectIdentity,
} from '../services/project-registration-identity';
import {
  expandTilde,
  getCommandFolderSearchPaths,
  ensureProjectStructure,
  ensureFolderProjectStructure,
  getFolderProjectRoot,
  getProjectSourcePath,
  createProjectSourceSymlink,
  ProjectSourceOccupiedError,
  parseOwnerRepo,
  resolveRepoProjectIdentity,
  slugifyFolderName,
} from '@archon/paths';
import { canonicalPath } from '@archon/paths/canonical-path';
import { shellWord } from '@archon/workflows/shell-word';
import { operatorDeclarations } from '../operations/operator-declarations';
import { parseGitRemote } from '@archon/paths/git-remote';
import { findCommandFiles } from '../utils/commands';
import { createLogger } from '@archon/paths';
import type { IGitHubAppAuthProvider } from '../github-auth/types';
import { installCredentialHelper } from '../github-auth/credential-helper-install';
import { resolveForgeAuth } from './forge-auth';
export { resolveForgeAuth } from './forge-auth';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('clone');
  return cachedLog;
}

export interface RegisterResult {
  codebaseId: string;
  name: string;
  repositoryUrl: string | null;
  defaultCwd: string;
  defaultBranch: string | null;
  commandCount: number;
  alreadyExisted: boolean;
}

export interface RegistrationOptions {
  name?: string;
  baseBranch?: string;
}

export interface CloneOptions extends RegistrationOptions {
  githubAppAuth?: Pick<IGitHubAppAuthProvider, 'getInstallationToken'>;
}

type AppCloneAuth = Pick<CloneOptions, 'githubAppAuth'>;

function appRepository(url: string, options: AppCloneAuth): { owner: string; repo: string } | null {
  if (!options.githubAppAuth) return null;
  const parsed = parseGitRemote(url);
  const github = new URL(resolveGitHubHost().webUrl);
  if (parsed.kind !== 'git' || parsed.remote.endpoint !== github.host) return null;
  const { form, repository } = parsed.remote;
  if (form === 'http' && github.protocol === 'https:')
    throw new ProjectRegistrationError('GitHub App URLs require HTTPS.');
  if (`${form}:` !== github.protocol) return null;
  const identity = parseOwnerRepo(repository);
  if (!identity)
    throw new ProjectRegistrationError('GitHub App URLs must identify an owner/repository.');
  return identity;
}

/**
 * The credentials a clone of `url` gets: an App installation token when `url` is on the
 * configured GitHub host over its scheme, otherwise the env token `resolveForgeAuth` binds to
 * the URL's host. `/clone` and GitHub webhook readiness both decide through here.
 */
export async function repositoryCredentials(
  url: string,
  options: AppCloneAuth
): Promise<CloneCredentials | undefined> {
  const repository = appRepository(url, options);
  return repository && options.githubAppAuth
    ? githubTokenCredentials(
        await options.githubAppAuth.getInstallationToken(repository.owner, repository.repo)
      )
    : resolveForgeAuth(url);
}

/** Install the refreshable credential helper an App-mode checkout needs once its clone token expires. */
export async function setupAppRepository(path: string): Promise<void> {
  const result = await installCredentialHelper(path);
  if (result.kind === 'failed') {
    throw new Error(
      `GitHub App repository setup requires the credential helper: ${result.error.message}`,
      { cause: result.error }
    );
  }
}

/** A clone source that names a local directory, which registers in place instead of cloning. */
function localCloneSource(url: string): string | null {
  if (url.startsWith('~')) return expandTilde(url);
  return isAbsolute(url) || url.startsWith('.') ? resolve(url) : null;
}

/** The one rule for which initial-registration choices a repeat registration of `existing` refuses. */
export function rejectExistingChoice(existing: Codebase, options: RegistrationOptions): void {
  const { projectRename: rename, projectSet: set } = operatorDeclarations;
  const name = options.name?.trim(); // An empty name is no name, as on first registration.
  if (name && name !== existing.name)
    throw new ProjectRegistrationError(
      `This path is already registered as project "${existing.name}"; name applies only to initial registration. Rename it with ${rename.name} (on the CLI: \`archon ${rename.cli.command.join(' ')} --project ${existing.id} --name ${shellWord(name)}\`), or name it "${existing.name}".`
    );
  if (options.baseBranch !== undefined)
    throw new ProjectRegistrationError(
      `baseBranch applies only to initial registration; this project is already registered. Change it with ${set.name} (on the CLI: \`archon ${set.cli.command.join(' ')} --project <id|name> --base-branch <name>\`), or set a run's base for one run.`
    );
}

function refuseOccupiedSource(error: unknown): never {
  if (!(error instanceof ProjectSourceOccupiedError)) throw error;
  throw new ProjectRegistrationError(
    `${error.message}. Inspect ${error.sourcePath} and repair the registration. ` +
      'Preserve the workspace state, artifacts and logs.',
    { cause: error }
  );
}

async function claimProjectName(
  codebases: Pick<IWorkflowHostStore['codebases'], 'listCodebaseClaims'>,
  project: ProjectIdentity
): Promise<string> {
  return allocateProjectName(project, await codebases.listCodebaseClaims());
}

async function findRegisteredRemote(
  codebases: Pick<IWorkflowHostStore['codebases'], 'listCodebaseClaims'>,
  remoteUrl: string
): Promise<Codebase | null> {
  const owner = await findRemoteOwner(await codebases.listCodebaseClaims(), remoteUrl);
  if (owner) assertAbsoluteDefaultCwd(owner.default_cwd, owner.name);
  return owner;
}

/** Registration and `setProjectBaseBranch` refuse an invalid branch name, or one missing where
 * runs read it: the selected remote, or with no remote the local repository (a Git failure throws,
 * never refuses). An unreachable remote, or several with none selected, only warns. */
export async function validateBaseBranch(path: string, branch: string): Promise<void> {
  await validateBaseBranchSyntax(branch);
  const { selected: remote, names } = await registrationRemotes(path);
  if (!remote && names.length === 0) {
    if (await localBranchExists(toRepoPath(path), toBranchName(branch))) return;
    throw new ConfiguredBaseBranchNotFoundError(branch, null);
  }
  if (!remote) {
    getLog().warn({ path, remotes: names }, 'registration.base_branch_remote_ambiguous');
    return;
  }
  const result = await inspectRemoteBranch(
    { kind: 'local', repoPath: toRepoPath(path), remote },
    branch
  );
  if (result.status === 'unavailable') {
    getLog().warn(
      { path, remote, evidence: result.evidence },
      'registration.base_branch_remote_unavailable'
    );
  } else if (!result.exists) {
    throw new ConfiguredBaseBranchNotFoundError(branch, remote);
  }
}

export type { ProjectBaseBranchInspection } from '../schemas/codebase';

export async function inspectProjectBaseBranch(
  source: CodebaseSource,
  options: CloneOptions = {}
): Promise<ProjectBaseBranchInspection> {
  source = codebaseSourceSchema.parse(source);
  let result;
  if (source.url !== undefined) {
    const validated = validateCloneUrl(source.url);
    if (!validated.ok) throw new ProjectRegistrationError(validated.error);
    const localPath = localCloneSource(validated.url);
    if (localPath) return inspectProjectBaseBranch({ path: localPath });
    result = await inspectRemoteDefaultBranch({
      kind: 'url',
      url: validated.url,
      credentials: await repositoryCredentials(validated.url, options),
    });
  } else {
    const requested = await canonicalPath(source.path);
    if (!(await findRepoRoot(requested))) return { kind: 'folder' };
    // Preview what registration does: read the settings of the checkout it registers.
    const path = await repositoryRegistrationPath(requested);
    const { selected: remote, names } = await registrationRemotes(path);
    if (!remote) {
      return {
        kind: 'repo',
        defaultBranch: null,
        reason: names.length ? 'ambiguous_remote' : 'no_remote',
      };
    }
    result = await inspectRemoteDefaultBranch({
      kind: 'local',
      repoPath: toRepoPath(path),
      remote,
    });
  }
  if (result.status === 'unavailable') {
    getLog().warn({ evidence: result.evidence }, 'registration.prefill_remote_unavailable');
    return { kind: 'repo', defaultBranch: null, reason: 'remote_unavailable' };
  }
  return {
    kind: 'repo',
    defaultBranch: result.defaultBranch,
    reason: result.defaultBranch ? null : 'unknown_head',
  };
}

async function loadRepositoryCommands(
  codebases: IWorkflowHostStore['codebases'],
  codebase: Codebase,
  targetPath: string,
  repositoryUrl: string | null,
  alreadyExisted: boolean
): Promise<RegisterResult> {
  // Auto-load commands if found
  let commandsLoaded = 0;
  for (const folder of getCommandFolderSearchPaths()) {
    const commandPath = join(targetPath, folder);
    try {
      await access(commandPath);
    } catch (error) {
      // The project is already registered; an unreadable command folder only skips its commands.
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        getLog().warn({ err: error, path: commandPath }, 'registration.command_folder_unavailable');
      }
      continue;
    }
    const markdownFiles = await findCommandFiles(commandPath);
    if (markdownFiles.length > 0) {
      const commands = { ...(await codebases.getCodebaseCommands(codebase.id)) };
      markdownFiles.forEach(({ commandName, relativePath }) => {
        commands[commandName] = {
          path: join(folder, relativePath),
          description: `From ${folder}`,
        };
      });
      await codebases.updateCodebaseCommands(codebase.id, commands);
      commandsLoaded = markdownFiles.length;
      break;
    }
  }

  return {
    codebaseId: codebase.id,
    name: codebase.name,
    repositoryUrl,
    defaultCwd: targetPath,
    defaultBranch: codebase.default_branch ?? null,
    commandCount: commandsLoaded,
    alreadyExisted,
  };
}

function deriveRepoCloneTarget(validatedUrl: string): {
  workingUrl: string;
  ownerName: string;
  repoName: string;
  targetPath: string;
} {
  const workingUrl = validatedUrl.replace(/\/+$/, '');
  const { owner: ownerName, repo: repoName } = cloneOwnerRepo(workingUrl);

  // Clone into project-centric source/ directory
  const targetPath = getProjectSourcePath(ownerName, repoName);

  return { workingUrl, ownerName, repoName, targetPath };
}

/**
 * The owner and repository directory a clone is stored under: the last two path
 * segments of a remote. A single-segment remote keeps its host and port, as
 * written, as the owner, so repositories on two ports of one host stay apart. A source the
 * parser does not read, such as the relative path `mirrors/app.git`, is a path:
 * its parent directory and base name.
 */
function cloneOwnerRepo(source: string): { owner: string; repo: string } {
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
    if ([owner, repo].some(name => name && /:.*[@?#]|[@?#].*:/.test(name))) owner = undefined;
  }
  if (!isDirectoryName(owner) || !isDirectoryName(repo)) {
    throw new Error(
      'Failed to clone repository: cannot derive an owner and repository directory from the URL'
    );
  }
  return { owner, repo };
}

/** One path component that stays inside its parent directory. */
function isDirectoryName(name: string | undefined): name is string {
  return !!name && name !== '.' && name !== '..' && !/[/\\\0]/.test(name);
}

/**
 * The owner and repository a remote names for its project name: its last two
 * path segments, or its host and its only segment. A sub-group path keeps only
 * the last two segments.
 */
function remoteOwnerRepo(remoteUrl: string): { owner: string; repo: string } | null {
  const parsed = parseGitRemote(remoteUrl);
  if (parsed.kind !== 'git') return null;
  const { host, segments } = parsed.remote;
  const repo = segments.at(-1);
  return repo ? { owner: segments.at(-2) ?? host, repo } : null;
}

async function cloneCheckout(
  workingUrl: string,
  targetPath: string,
  credentials: CloneCredentials | undefined
): Promise<void> {
  await addSafeDirectory(toRepoPath(targetPath));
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

/** Reuse a registered checkout, recloning it only when it is the missing managed source. */
async function reuseRegisteredCheckout(
  codebases: IWorkflowHostStore['codebases'],
  existing: Codebase,
  workingUrl: string,
  options: CloneOptions,
  appSource: ReturnType<typeof appRepository>
): Promise<RegisterResult> {
  rejectExistingChoice(existing, options);
  const identity = resolveRepoProjectIdentity(existing.name, existing.default_cwd);
  const managedSource = identity && getProjectSourcePath(identity.owner, identity.repo);
  const isManaged =
    managedSource !== null && resolve(existing.default_cwd) === resolve(managedSource);
  const checkoutPath = isManaged ? resolve(existing.default_cwd) : existing.default_cwd;
  let missing = false;
  try {
    await access(join(checkoutPath, '.git'));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    missing = true;
  }
  if (missing) {
    if (!identity || !isManaged)
      throw new ProjectRegistrationError(
        missingCheckoutMessage(existing.name, existing.default_cwd)
      );
    const remoteUrl = existing.repository_url ?? workingUrl;
    await assertSavedCheckoutRemote(existing.default_cwd, remoteUrl, managedSource);
    const credentials = await repositoryCredentials(workingUrl, options);
    await ensureProjectStructure(identity.owner, identity.repo).catch(refuseOccupiedSource);
    await cloneCheckout(workingUrl, checkoutPath, credentials);
  } else if (existing.repository_url) {
    await assertSavedCheckoutRemote(existing.default_cwd, existing.repository_url, managedSource);
  }
  if (appSource) await setupAppRepository(checkoutPath);
  if (checkoutPath !== existing.default_cwd) {
    await codebases.updateCodebase(existing, { default_cwd: checkoutPath });
  }
  return loadRepositoryCommands(codebases, existing, checkoutPath, existing.repository_url, true);
}

async function assertCloneDestinationAvailable(targetPath: string): Promise<void> {
  let directoryExists = false;
  try {
    await access(join(targetPath, '.git'));
    directoryExists = true;
  } catch {
    // A missing checkout can be cloned; git reports other destination failures.
  }
  if (directoryExists) {
    throw new ProjectRegistrationError(
      `Directory already exists: ${targetPath}\n\nNo matching codebase found in database. Remove the directory and re-clone.`
    );
  }
}

async function validateBaseBranchSyntax(baseBranch: string | undefined): Promise<void> {
  if (baseBranch === undefined) return;
  await validateBranchName(baseBranch).catch((error: unknown) => {
    throw error instanceof InvalidBaseBranchError
      ? new ProjectRegistrationError(error.message)
      : error;
  });
}

/**
 * Clone a repository from a URL and register it in the supplied store.
 * Local paths (absolute, or starting with ~ or .) are delegated to registerRepository
 * to avoid wrong owner/repo naming. See #383 for broader rethink.
 */
export async function cloneRepository(
  codebases: IWorkflowHostStore['codebases'],
  repoUrl: string,
  options: CloneOptions = {}
): Promise<RegisterResult> {
  const validatedUrl = validateCloneUrl(repoUrl);
  if (!validatedUrl.ok) {
    throw new ProjectRegistrationError(`Failed to clone repository: ${validatedUrl.error}`);
  }
  repoUrl = validatedUrl.url;

  // Local paths should be registered (symlink), not cloned (copied)
  const localPath = localCloneSource(repoUrl);
  if (localPath) return registerRepository(codebases, localPath, options);

  const appSource = appRepository(repoUrl, options);
  const derived = deriveRepoCloneTarget(repoUrl);
  const { workingUrl } = derived;
  const existing = await findRegisteredRemote(codebases, workingUrl);
  if (existing) return reuseRegisteredCheckout(codebases, existing, workingUrl, options, appSource);

  const name = await claimProjectName(codebases, {
    kind: 'repo',
    name: `${derived.ownerName}/${derived.repoName}`,
    default_cwd: derived.targetPath,
  });
  const { owner: ownerName, repo: repoName } = parseOwnerRepo(name) ?? {
    owner: derived.ownerName,
    repo: derived.repoName,
  };
  const targetPath = getProjectSourcePath(ownerName, repoName);
  await assertCloneDestinationAvailable(targetPath);
  await validateBaseBranchSyntax(options.baseBranch);

  const credentials = await repositoryCredentials(workingUrl, options);
  await ensureProjectStructure(ownerName, repoName).catch(refuseOccupiedSource);
  await cloneCheckout(workingUrl, targetPath, credentials);

  let codebase: Codebase;
  try {
    getLog().debug({ path: targetPath }, 'safe_directory_added');
    if (appSource) await setupAppRepository(targetPath);
    if (options.baseBranch !== undefined) await validateBaseBranch(targetPath, options.baseBranch);
    codebase = await codebases.createCodebase({
      name,
      repository_url: workingUrl,
      default_cwd: targetPath,
      default_branch: options.baseBranch ?? null,
    });
  } catch (error) {
    await removeFailedCheckout(codebases, targetPath, error);
    throw error;
  }

  const result = await loadRepositoryCommands(codebases, codebase, targetPath, workingUrl, false);
  getLog().info({ name, targetPath }, 'clone_completed');
  return result;
}

/** Remove a fresh checkout whose registration failed; a failed removal reports both errors. */
async function removeFailedCheckout(
  codebases: IWorkflowHostStore['codebases'],
  targetPath: string,
  registrationError: unknown
): Promise<void> {
  // Where the checkout still is: cleanup can fail before the move, after it, or after the delete.
  let leftover: string | undefined = targetPath;
  try {
    await codebases.removeUnregisteredCheckout(targetPath, async detached => {
      leftover = detached;
      await rm(detached, { recursive: true });
      leftover = undefined;
    });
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

/** Register an existing local repository in the supplied store (no git clone). */
export async function registerRepository(
  codebases: IWorkflowHostStore['codebases'],
  localPath: string,
  options: RegistrationOptions = {}
): Promise<RegisterResult> {
  localPath = await canonicalPath(localPath);
  await assertRegistrableCheckout(localPath);

  // Git's physical common directory proves linked-checkout ownership without
  // conflating separate clones, remotes, names, or branches (#1192).
  const findRegistered = (): Promise<Codebase | null> =>
    findCodebaseForCheckoutPath(localPath, {
      findCodebaseByDefaultCwd: codebases.findCodebaseByDefaultCwd,
      listCodebaseClaims: codebases.listCodebaseClaims,
    });
  const existing = await findRegistered();
  if (existing) return existingRepository(existing, options);

  const { codebase, created } = await createRepositoryRow(
    codebases,
    localPath,
    options,
    findRegistered
  ).catch(async (error: unknown) => ({
    codebase: await registeredAfterFailure(error, findRegistered, localPath),
    created: false,
  }));
  if (!created) return existingRepository(codebase, options);
  return loadRepositoryCommands(
    codebases,
    codebase,
    codebase.default_cwd,
    codebase.repository_url,
    false
  );
}

/**
 * The project a registration that failed after reading "not registered" lost to, else its
 * own error. That read runs outside the store's lock, so a concurrent registration of the
 * same path can commit between it and any later step. Every refusal that follows is then
 * really "already registered", which the lookup decides, never the error.
 */
async function registeredAfterFailure(
  error: unknown,
  findRegistered: () => Promise<Codebase | null>,
  path: string
): Promise<Codebase> {
  const winner = await findRegistered().catch((lookupError: unknown) => {
    getLog().warn({ err: lookupError, path }, 'registration.relookup_failed');
    throw error;
  });
  if (!winner) throw error;
  return winner;
}

/** Claim a name, create storage and insert the row, unless the checkout got registered. */
async function createRepositoryRow(
  codebases: IWorkflowHostStore['codebases'],
  localPath: string,
  options: RegistrationOptions,
  findRegistered: () => Promise<Codebase | null>
): Promise<{ codebase: Codebase; created: boolean }> {
  const registeredPath = await repositoryRegistrationPath(localPath);
  if (registeredPath !== localPath) {
    await assertRegistrableCheckout(registeredPath);
    // The lookup above found no repository there, so any row is a folder project, whose
    // identity a worktree does not inherit; a second row at one path would split the project.
    const folder = await codebases.findCodebaseByDefaultCwd(registeredPath);
    if (folder) {
      throw new ProjectRegistrationError(
        `Project "${folder.name}" is registered as a folder project at ${folder.default_cwd}, ` +
          `the primary checkout of ${localPath}. Use that project, or register this worktree ` +
          'as a folder project.'
      );
    }
  }

  // The registered checkout's settings choose the remote, as they govern the project's runs
  // and every later ownership check of the stored row.
  const remoteUrl = await unclaimedRegistrationRemote(codebases, registeredPath);
  if (options.baseBranch !== undefined)
    await validateBaseBranch(registeredPath, options.baseBranch);
  const name = await claimProjectName(codebases, {
    kind: 'repo',
    name: options.name?.trim() || registrationName(registeredPath, remoteUrl),
    default_cwd: registeredPath,
  });
  // The name came from the claims read just now. A registration of this checkout that
  // committed before that read made this caller claim a free `-2` name: storage created under
  // it would belong to nothing. One that commits later took the same name, and its storage.
  const registered = await findRegistered();
  if (registered) return { codebase: registered, created: false };
  await createRegisteredProjectStorage(name, registeredPath);

  // default_cwd is the real local path (not the symlink)
  const codebase = await codebases.createCodebase({
    name,
    repository_url: remoteUrl ?? undefined,
    default_cwd: registeredPath,
    default_branch: options.baseBranch ?? null,
  });
  return { codebase, created: true };
}

/** Trust `path` for Git and refuse it unless Git reads it as a repository. */
async function assertRegistrableCheckout(path: string): Promise<void> {
  await trustRegisteredPath(path);
  try {
    await execFileAsync('git', ['-C', path, 'rev-parse', '--git-dir']);
  } catch (error) {
    throw new Error(`Path is not a git repository: ${path} (${(error as Error).message})`);
  }
}

/** The answer for a checkout a project already holds: unchanged, its remote still the saved one. */
export async function existingRepository(
  existing: Codebase,
  options: RegistrationOptions
): Promise<RegisterResult> {
  rejectExistingChoice(existing, options);
  if (existing.repository_url)
    await assertCheckoutRemote(existing.default_cwd, existing.repository_url);
  return existingRegistration(existing);
}

export function existingRegistration(existing: Codebase): RegisterResult {
  return {
    codebaseId: existing.id,
    name: existing.name,
    repositoryUrl: existing.repository_url,
    defaultCwd: existing.default_cwd,
    defaultBranch: existing.default_branch ?? null,
    commandCount: 0,
    alreadyExisted: true,
  };
}

/**
 * The remote URL the checkout at `registeredPath` selects, or null when none is selected.
 * Refuses a remote another project already owns.
 */
async function unclaimedRegistrationRemote(
  codebases: IWorkflowHostStore['codebases'],
  registeredPath: string
): Promise<string | null> {
  const { selected, names } = await registrationRemotes(registeredPath);
  // Another project's row owning one of this checkout's remotes refuses registration when
  // that remote is the selected one; when none is selected, as the checkout then registers
  // without a URL and owns none of them; or when the row's checkout cannot be found.
  // assertCheckoutRemote takes any remote as proof of ownership, and after
  // `git worktree remove` Git keeps no other link to a row an older version stored at a
  // linked worktree. A live clone owning only an unselected remote registers separately.
  let selectedUrl: string | null = null;
  for (const remote of selected ? [selected, ...names.filter(n => n !== selected)] : names) {
    const url = await effectiveRegistrationUrl(registeredPath, remote);
    if (remote === selected) selectedUrl = url;
    const owner = url && (await findRegisteredRemote(codebases, url));
    if (!owner) continue;
    const missing = await isCheckoutMissing(owner.default_cwd);
    if (remote === selected || !selected || missing) {
      throw remoteOwnedError(owner, registeredPath, missing);
    }
  }
  return selectedUrl;
}

/** `owner/repo` from the remote URL, else the checkout's directory name. */
function registrationName(localPath: string, remoteUrl: string | null): string {
  const named = remoteUrl ? remoteOwnerRepo(remoteUrl) : null;
  return named ? `${named.owner}/${named.repo}` : basename(localPath);
}

/** Create the project structure and its source symlink to the real checkout. */
async function createRegisteredProjectStorage(name: string, localPath: string): Promise<void> {
  const identity = resolveRepoProjectIdentity(name, localPath);
  if (!identity)
    throw new ProjectRegistrationError(`Cannot derive project storage for ${localPath}`);
  const { owner: projOwner, repo: projRepo } = identity;
  await ensureProjectStructure(projOwner, projRepo).catch(refuseOccupiedSource);
  await createProjectSourceSymlink(projOwner, projRepo, localPath).catch(refuseOccupiedSource);
  getLog().info(
    { owner: projOwner, repo: projRepo, path: getProjectSourcePath(projOwner, projRepo) },
    'project_structure_created'
  );
}

/**
 * Build an accurate path-validation error from a `stat` failure —
 * `ENOENT` really is "does not exist", but `EACCES`/`ENOTDIR`/`ELOOP` are not,
 * and mislabeling them "Path does not exist" sends the user chasing a typo
 * instead of a permissions/symlink problem. The raw errno message is preserved.
 */
function pathValidationError(path: string, error: Error): ProjectRegistrationError {
  const reasonByCode: Record<string, string> = {
    EACCES: 'Permission denied',
    ENOTDIR: 'A path segment is not a directory',
    ELOOP: 'Too many symbolic links',
  };
  const code = (error as NodeJS.ErrnoException).code ?? '';
  const reason = reasonByCode[code] ?? 'Path does not exist';
  return new ProjectRegistrationError(`${reason}: ${path} (${error.message})`);
}

/**
 * Register a folder project (`kind: 'folder'`). Archon applies no git machinery;
 * runs happen in place by default. The directory may or may not be a git
 * repository; git operations belong to the user and agent.
 *
 * Unlike {@link registerRepository}, this performs NO git validation and creates
 * NO `source/` symlink: a folder project runs in place at its real path. Named
 * artifact/log storage lives under `~/.archon/workspaces/_folder/<slug>/`.
 */
export async function registerFolder(
  codebases: IWorkflowHostStore['codebases'],
  localPath: string,
  name?: string,
  options: RegistrationOptions = {}
): Promise<RegisterResult> {
  if (options.baseBranch !== undefined)
    throw new ProjectRegistrationError('Folder projects have no base branch; remove baseBranch.');
  // `canonicalPath` is the one canonicalizer for `default_cwd`; the CLI
  // gate, `archon doctor` and the `projectAdd` operation all resolve through it, so a
  // symlinked root (macOS `/tmp` → `/private/tmp`) or a Windows 8.3 short path
  // registers under exactly the string those lookups will ask for (#2927).
  const resolvedPath = await canonicalPath(localPath);

  // The stat below is the existence gate: canonicalization is fail-safe and
  // returns the unresolved path, so a missing/unreadable path surfaces here with
  // its real errno rather than being registered. It also rejects a symlink to a
  // file, which realpath resolves happily (no git check on this path).
  let isDirectory = false;
  try {
    isDirectory = (await stat(resolvedPath)).isDirectory();
  } catch (error) {
    throw pathValidationError(resolvedPath, error as Error);
  }
  if (!isDirectory) {
    throw new ProjectRegistrationError(`Path is not a directory: ${resolvedPath}`);
  }

  const choice = { ...options, name };
  const findRegistered = (): Promise<Codebase | null> =>
    codebases.findCodebaseByDefaultCwd(resolvedPath);
  const existing = await findRegistered();
  if (existing) return existingFolder(existing, resolvedPath, choice);

  const { codebase, created } = await createFolderRow(
    codebases,
    resolvedPath,
    name,
    findRegistered
  ).catch(async (error: unknown) => ({
    codebase: await registeredAfterFailure(error, findRegistered, resolvedPath),
    created: false,
  }));
  if (!created) return existingFolder(codebase, resolvedPath, choice);

  const slug = slugifyFolderName(codebase.name);
  getLog().info(
    {
      name: codebase.name,
      path: resolvedPath,
      id: codebase.id,
      slug,
      storage: getFolderProjectRoot(slug),
    },
    'project.register_folder_completed'
  );

  return {
    codebaseId: codebase.id,
    name: codebase.name,
    repositoryUrl: null,
    defaultCwd: resolvedPath,
    defaultBranch: null,
    commandCount: 0,
    alreadyExisted: false,
  };
}

/** Claim a name, create storage and insert the row, unless the folder got registered. */
async function createFolderRow(
  codebases: IWorkflowHostStore['codebases'],
  resolvedPath: string,
  name: string | undefined,
  findRegistered: () => Promise<Codebase | null>
): Promise<{ codebase: Codebase; created: boolean }> {
  const projectName = await claimProjectName(codebases, {
    kind: 'folder',
    name: name?.trim() || basename(resolvedPath),
    default_cwd: resolvedPath,
  });
  // As in createRepositoryRow: a registration of this folder that committed before the claims
  // were read made this caller claim a free `-2` name, whose storage would belong to nothing.
  const registered = await findRegistered();
  if (registered) return { codebase: registered, created: false };

  // Create the _folder/<slug>/{artifacts,logs} storage structure (no source/,
  // no worktrees/ — folder projects are never git-isolated).
  await ensureFolderProjectStructure(slugifyFolderName(projectName));
  const codebase = await codebases.createCodebase({
    name: projectName,
    default_cwd: resolvedPath,
    kind: 'folder',
  });
  return { codebase, created: true };
}

/** The answer for a folder path a project already holds: a repo row refuses, else unchanged. */
function existingFolder(
  existing: Codebase,
  path: string,
  options: RegistrationOptions
): RegisterResult {
  if (existing.kind !== 'folder') {
    throw new ProjectRegistrationError(
      `Project "${existing.name}" is already registered as a repo at ${path}; cannot register it as a folder project.`
    );
  }
  rejectExistingChoice(existing, options);
  return existingRegistration(existing);
}

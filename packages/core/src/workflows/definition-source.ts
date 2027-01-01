/**
 * A run's definitions: the project's workflows, commands, scripts, in-repository packs,
 * `.archon/config.yaml` and pack settings (`.archon/packs`) as they are on the base branch
 * fetched now, with the files uncommitted in the operator's checkout laid on top.
 *
 * The two layers are composed into a temporary directory that only feeds the run's
 * capture; nothing is written into the run's checkout or the operator's. The operator's
 * checkout is only read: the fetch moves the remote-tracking ref and nothing else.
 * Changes committed on the checkout's own branch are not a layer: only what is
 * uncommitted is laid on the base.
 *
 * A run whose workflows come from an explicit source still takes its pack settings by this
 * rule (`withBasePackSettings`): they are the project's, not the source's.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  commitOf,
  ConfiguredBaseBranchNotFoundError,
  execFileAsync,
  fetchBranch,
  getDefaultBranch,
  mergeBase,
  toBranchName,
  toRepoPath,
} from '@archon/git';
import { baseBranchFix, resolveWorktreeBase, type BaseBranchSource } from '@archon/isolation';
import { getArchonTempPath } from '@archon/paths';
import { redactKnownSecrets } from '@archon/paths/credential-redaction';
import type { WorkflowDeps } from '@archon/workflows/deps';
import type {
  BaseRunDefinitions,
  DefinitionFiles,
  RunDefinitions,
} from '@archon/workflows/schemas/run-definitions';
import type { CheckedVersion } from '@archon/workflows/schemas/validation-result';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';
import type { WorkflowLoadResult } from '@archon/workflows/schemas/workflow';
import type { WorkflowGithubDeps } from '@archon/workflows/run-credential-env';
import {
  baseRefName,
  changedPaths,
  commitView,
  DefinitionViewError,
  loadablePackFolder,
  PACK_SETTINGS_DIR,
  PROJECT_CONFIG_FILE,
  projectDefinitionPaths,
  sameEntry,
  worktreeView,
  writeEntry,
  writeView,
  type DefinitionView,
  type FrozenPackSettings,
} from '@archon/workflows/workflow-source';
import { readFile } from 'node:fs/promises';
import { parseConfigMapping } from '../config/config-file';
import { loadRepoConfig } from '../config/config-loader';
import { ConfigParseError, isConfigRecord } from '../config/config-validation';
import { oncePerCheckout } from '../services/codebase-checkout-resolver';
import { type BindingCheck, bindingRefusal, type IsKnownUser } from './binding-acceptance';
import { selectStartedWorkflow } from './binding-workflow';
import {
  readRemoteAs,
  type RemoteReadIdentity,
  remoteReadIdentity,
  remoteWasUnreadable,
  unreadableRemoteFix,
} from './remote-read';
import type { OnBindingFile } from './trigger-files';
import type { Codebase } from '../schemas/codebase';

const FETCH_TIMEOUT_MS = 60_000;

/** A start refused because its definitions cannot be composed; the message says why. */
export class DefinitionSourceError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'DefinitionSourceError';
  }
}

export interface LayeredDefinitionsInput {
  /** The operator's checkout. Read, never changed. */
  checkout: string;
  /** The registered checkout, whose `worktree.remote` and `worktree.baseBranch` apply. */
  repoPath?: string;
  /** `--base`, a binding's base, or the item's landing branch. */
  baseOverride?: string;
  /** The registered project's default branch. */
  defaultBranch?: string;
  /** The registered project this base belongs to, for an actionable default-branch refusal. */
  project?: { id: string; name: string };
  /**
   * Who the base's remote reads (default-branch detection and the fetch) authenticate as;
   * this process when unset. A binding's start and its check set it to the binding's run-as
   * user's GitHub identity, so they never borrow the caller's credential, nor its scrub.
   * Local reads stay on this process's env. Called only when the remote is read, since
   * resolving it can fail.
   */
  remoteIdentity?: () => Promise<RemoteReadIdentity>;
}

export interface ComposedDefinitions {
  /** A project root holding the composed definitions; removed when `use` returns. */
  root: string;
  definitions: BaseRunDefinitions;
  /** The project's pack settings, under the same root. */
  packSettings: FrozenPackSettings;
}

/** Reads only: no index refresh is written into the operator's checkout. */
async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    timeout: FETCH_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  return stdout;
}

function nulList(stdout: string): string[] {
  return stdout.split('\0').filter(entry => entry.length > 0);
}

const short = (commit: string): string => commit.slice(0, 12);

/** The base commit and the checkout's place on it, before any path is read. */
interface LayerBase {
  /** The top of the repository, and the project's path below it (empty at the top). */
  top: string;
  prefix: string;
  remote: string | undefined;
  branch: string;
  commit: string;
  /** Where composed files are written, laid out from `top`. */
  tree: string;
}

/** Both layers written under `root`, the project's own root in the temporary tree. */
interface ComposedLayers extends LayerBase {
  root: string;
  mergeBase: string;
  /** Every file taken from the checkout, relative to the project root. */
  localFiles: BaseRunDefinitions['local_files'];
}

/** The top of the repository `checkout` is in, and its path below it (empty at the top). */
async function repositoryPlace(checkout: string): Promise<{ top: string; prefix: string }> {
  // One line each; the prefix line is empty at the top of the repository.
  const [top = '', prefix = ''] = (
    await git(checkout, ['rev-parse', '--show-toplevel', '--show-prefix'])
  )
    .split('\n')
    .map(line => line.trim());
  return { top, prefix };
}

/**
 * The files at `paths` that differ between the working tree at `top` and its HEAD, given the
 * view of each: what is uncommitted there. An added file git ignores says so.
 */
async function uncommittedFiles(
  top: string,
  paths: readonly string[],
  committed: DefinitionView,
  worktree: DefinitionView
): Promise<DefinitionFiles> {
  const changed = changedPaths(committed, worktree);
  if (changed.length === 0) return [];
  const ignored = await ignoredFiles(top, paths);
  return changed.map(({ path, change }) => ({
    path,
    change: change === 'added' && ignored.has(path) ? 'ignored' : change,
  }));
}

/** `files`, relative to the repository's top, as paths relative to the project's root. */
function belowPrefix(files: DefinitionFiles, prefix: string): DefinitionFiles {
  return files.map(({ path, change }) => ({ path: path.slice(prefix.length), change }));
}

/**
 * Which version of a project's files a reader of `checkout` as it is now sees: its commit, and
 * the definition files uncommitted there, by the rule a start takes its local layer by. Nothing
 * is fetched or written. What cannot be told is said in `problem` and never thrown: the reader
 * has its answer either way.
 */
export async function readCheckedVersion(checkout: string): Promise<CheckedVersion> {
  if (!(await insideGit(checkout))) return { checkout, commit: null, uncommitted: null };
  let commit: string | null = null;
  try {
    commit = (await commitOf(toRepoPath(checkout), 'HEAD')) ?? null;
    if (commit === null) return { checkout, commit, uncommitted: null };
    if ((await loadablePackFolder(checkout)) !== null)
      return {
        checkout,
        commit,
        uncommitted: null,
        problem: 'this folder is itself a workflow pack, whose uncommitted files are not listed',
      };
    const { top, prefix } = await repositoryPlace(checkout);
    const paths = [
      ...projectDefinitionPaths([await readCommandFolder(checkout)]),
      PACK_SETTINGS_DIR,
    ].map(path => `${prefix}${path}`);
    const files = await uncommittedFiles(
      top,
      paths,
      await commitView(top, commit, paths),
      await worktreeView(top, paths)
    );
    return { checkout, commit, uncommitted: belowPrefix(files, prefix) };
  } catch (error) {
    return { checkout, commit, uncommitted: null, problem: (error as Error).message };
  }
}

/**
 * Compose the base and local layers of the project-relative paths `pathsOf` names, hand the
 * result to `use`, then remove it.
 *
 * Refuses, with a {@link DefinitionSourceError} that names the files or the ref, when the
 * base cannot be fetched or read, when the checkout has no commit or shares no history
 * with the base, when git cannot read the checkout's HEAD or that merge base, and when a
 * file uncommitted in the checkout also changed on the base since the checkout's merge base
 * with it. There is no fallback to the checkout as it is.
 */
async function composeLayers<T>(
  input: LayeredDefinitionsInput,
  pathsOf: (base: LayerBase) => Promise<string[]>,
  use: (composed: ComposedLayers) => Promise<T>
): Promise<T> {
  const { top, prefix } = await repositoryPlace(input.checkout);
  const { remote, branch, commit } = await fetchBase(input);
  const head = await readHead(top, input.checkout);
  const ref = baseRefName({ remote, branch });
  const meetingPoint = await readMergeBase(top, input.checkout, head, commit, ref);

  const temp = getArchonTempPath();
  await mkdir(temp, { recursive: true });
  const tempRoot = await mkdtemp(join(temp, 'definitions-'));
  try {
    const tree = join(tempRoot, 'tree');
    await mkdir(tree);
    const at: LayerBase = { top, prefix, remote, branch, commit, tree };
    const paths = (await pathsOf(at)).map(path => `${prefix}${path}`);
    // One enumeration for every layer: each view resolves links and submodules alike.
    // A commit's tree never changes, so each distinct commit is read once: the checkout
    // usually sits on the base commit or its merge base. No view is mutated after reading.
    const commitViews = new Map<string, Promise<DefinitionView>>();
    const viewAt = (at: string): Promise<DefinitionView> => {
      let view = commitViews.get(at);
      if (view === undefined) {
        view = readView(() => commitView(top, at, paths));
        commitViews.set(at, view);
      }
      return view;
    };
    const base = await viewAt(commit);
    const worktree = await readView(() => worktreeView(top, paths));
    const committed = await viewAt(head);
    const local = await uncommittedFiles(top, paths, committed, worktree);
    if (local.length > 0) {
      const mergeBaseView = await viewAt(meetingPoint);
      refuseConflicts(
        input.checkout,
        local,
        { base, mergeBase: mergeBaseView, worktree },
        { mergeBase: meetingPoint, commit, ref },
        prefix
      );
    }
    await writeView(base, tree);
    for (const { path } of local) await writeEntry(tree, path, worktree.get(path));
    return await use({
      ...at,
      root: join(tree, prefix),
      mergeBase: meetingPoint,
      localFiles: belowPrefix(local, prefix),
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

/**
 * A project's definitions, composed by {@link composeLayers}; the composed config must be
 * valid too.
 */
export async function withLayeredDefinitions<T>(
  input: LayeredDefinitionsInput,
  use: (composed: ComposedDefinitions) => Promise<T>
): Promise<T> {
  return composeLayers(
    input,
    async ({ top, prefix, commit, tree }) => {
      // The folders only widen what is read. Validating either config here would refuse a
      // committed fault the uncommitted layer repairs; the composed config is validated below.
      const localFolder = await readCommandFolder(input.checkout);
      // The base's own `commands.folder` can widen the paths, so the config comes first.
      await writeView(
        await readView(() => commitView(top, commit, [`${prefix}${PROJECT_CONFIG_FILE}`])),
        tree
      );
      const baseFolder = await readCommandFolder(join(tree, prefix));
      return [...projectDefinitionPaths([localFolder, baseFolder]), PACK_SETTINGS_DIR];
    },
    async composed => {
      const { root, remote, branch, commit, mergeBase, localFiles } = composed;
      await refuseInvalidConfig(root, localFiles, baseRefName({ remote, branch }));
      return await use({
        root,
        definitions: {
          from: 'base',
          ...(remote !== undefined ? { remote } : {}),
          branch,
          commit,
          merge_base: mergeBase,
          checkout: input.checkout,
          local_files: localFiles,
        },
        packSettings: composedPackSettings(input, composed),
      });
    }
  );
}

/**
 * A project's pack settings alone, composed by {@link composeLayers}, for a run whose
 * workflows come from an explicit source. No other file is read, so a conflict in a workflow
 * file, or an invalid config, does not refuse it.
 */
export async function withBasePackSettings<T>(
  input: LayeredDefinitionsInput,
  use: (packSettings: FrozenPackSettings) => Promise<T>
): Promise<T> {
  return composeLayers(
    input,
    async () => [PACK_SETTINGS_DIR],
    composed => use(composedPackSettings(input, composed))
  );
}

function isPackSettingsFile(path: string): boolean {
  return path.startsWith(`${PACK_SETTINGS_DIR}/`);
}

function composedPackSettings(
  input: LayeredDefinitionsInput,
  { root, remote, branch, commit, localFiles }: ComposedLayers
): FrozenPackSettings {
  return {
    root,
    record: {
      ...(remote !== undefined ? { remote } : {}),
      branch,
      commit,
      checkout: input.checkout,
      local_files: localFiles.filter(file => isPackSettingsFile(file.path)),
    },
  };
}

/**
 * The remote and branch a run's base is: the override, else the registered checkout's
 * `worktree.baseBranch`, else the project's default branch, else the remote's HEAD. The
 * precedence worktree creation uses, so the base definitions are read from and the base a
 * worktree is cut from are one branch. A repository with no remote has a local base, as
 * creation has: the configured branch, else the registered checkout's current branch.
 */
export async function resolveDefinitionsBase(
  input: LayeredDefinitionsInput
): Promise<{ remote: string | undefined; branch: string; source?: BaseBranchSource }> {
  const repoPath = input.repoPath ?? input.checkout;
  try {
    const worktreeConfig = (await loadRepoConfig(repoPath)).worktree ?? null;
    const base = await resolveWorktreeBase(toRepoPath(repoPath), worktreeConfig, {
      baseOverride: input.baseOverride ? toBranchName(input.baseOverride) : undefined,
      baseBranch: input.defaultBranch ? toBranchName(input.defaultBranch) : undefined,
    });
    const { remote } = base;
    if (remote === undefined) return base;
    return {
      remote,
      branch:
        base.branch ??
        (await readRemoteAs(await input.remoteIdentity?.(), env =>
          getDefaultBranch(toRepoPath(input.checkout), remote, env)
        )),
      ...(base.source === undefined ? {} : { source: base.source }),
    };
  } catch (error) {
    throw new DefinitionSourceError(
      `Cannot read the base branch for this run: ${(error as Error).message}`,
      { cause: error }
    );
  }
}

/**
 * The `commands.folder` one copy of the project config names, before composition. Values
 * are checked on the composed config, so a committed fault an uncommitted copy repairs does
 * not refuse the run. A copy that is not valid YAML names no folder here, and only here: if
 * the run composes that copy, `refuseInvalidConfig` refuses the run, naming it; if the
 * other copy replaces it, that copy's folder is the one read. Any other read error throws.
 */
async function readCommandFolder(root: string): Promise<string | undefined> {
  const path = join(root, PROJECT_CONFIG_FILE);
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let commands: unknown;
  try {
    commands = parseConfigMapping(content, path, 'repo').commands;
  } catch (error) {
    if (error instanceof ConfigParseError) return undefined;
    throw error;
  }
  const folder = isConfigRecord(commands) ? commands.folder : undefined;
  return typeof folder === 'string' ? folder : undefined;
}

/** The composed config is the one the run uses, so it is the one that must be valid. */
async function refuseInvalidConfig(
  root: string,
  local: readonly { path: string }[],
  ref: string
): Promise<void> {
  try {
    await loadRepoConfig(root);
  } catch (error) {
    const side = local.some(file => file.path === PROJECT_CONFIG_FILE)
      ? 'the uncommitted copy in the checkout'
      : `the copy on ${ref}`;
    throw new DefinitionSourceError(
      `This run's ${PROJECT_CONFIG_FILE}, ${side}, is invalid: ${(error as Error).message}`,
      { cause: error }
    );
  }
}

/**
 * The base commit, fetched now from its remote. With no remote there is nothing to fetch:
 * the local branch is the base, as it is for the worktree cut from it.
 */
async function fetchBase(
  input: LayeredDefinitionsInput
): Promise<{ remote: string | undefined; branch: string; commit: string }> {
  const repo = toRepoPath(input.checkout);
  const { remote, branch, source } = await resolveDefinitionsBase(input);
  const ref = baseRefName({ remote, branch });
  try {
    if (remote !== undefined)
      await readRemoteAs(await input.remoteIdentity?.(), env =>
        fetchBranch(repo, remote, toBranchName(branch), { timeout: FETCH_TIMEOUT_MS, env })
      );
    const local = remote === undefined ? `refs/heads/${ref}` : `refs/remotes/${ref}`;
    const commit = await commitOf(repo, local);
    if (commit === undefined) throw new Error(`${local} names no commit in ${input.checkout}.`);
    return { remote, branch, commit };
  } catch (error) {
    // The named branch is proven absent: the fix is the setting that named it.
    const fix =
      error instanceof ConfiguredBaseBranchNotFoundError && source !== undefined
        ? baseBranchFix(source, input.project)
        : undefined;
    throw new DefinitionSourceError(
      `Cannot read ${ref}, the base branch this run reads from: ${(error as Error).message}${fix === undefined ? '' : ` ${fix}`}`,
      { cause: error }
    );
  }
}

async function readHead(top: string, checkout: string): Promise<string> {
  let head: string | undefined;
  try {
    head = await commitOf(toRepoPath(top), 'HEAD');
  } catch (error) {
    throw new DefinitionSourceError(
      `The HEAD of the checkout at ${checkout} could not be read: ${(error as Error).message}`,
      { cause: error }
    );
  }
  // Git answers alike for an unborn HEAD, a missing commit object and a broken branch ref.
  if (head === undefined)
    throw new DefinitionSourceError(
      `The checkout at ${checkout} has no commit, so its uncommitted changes cannot be laid on the base branch.`
    );
  return head;
}

async function readMergeBase(
  top: string,
  checkout: string,
  head: string,
  commit: string,
  ref: string
): Promise<string> {
  // A checkout on the base commit, the usual case, needs no git to know where they meet.
  if (head === commit) return commit;
  let base: string | null;
  try {
    base = await mergeBase(toRepoPath(top), head, commit);
  } catch (error) {
    throw new DefinitionSourceError(
      `The merge base of the checkout at ${checkout} (${short(head)}) and ${ref} (${short(commit)}) ` +
        `could not be read: ${(error as Error).message}`,
      { cause: error }
    );
  }
  if (base === null)
    throw new DefinitionSourceError(
      `The checkout at ${checkout} (${short(head)}) shares no history with ${ref} (${short(commit)}), ` +
        'so its uncommitted changes cannot be laid on the base branch. Run in place to use it as ' +
        "it is: archon workflow run --no-worktree, or a binding's isolation: in-place."
    );
  return base;
}

/** The paths git reports ignored under `paths`, relative to `top`. */
async function ignoredFiles(top: string, paths: readonly string[]): Promise<Set<string>> {
  return new Set(
    nulList(
      await git(top, [
        'ls-files',
        '-z',
        '--others',
        '--ignored',
        '--exclude-standard',
        '--',
        ...paths,
      ])
    )
  );
}

/**
 * A local file the base also changed since the merge base is the operator's to settle,
 * unless both made the same change. Compared on resolved views, so a base that retargets
 * a symlink conflicts with a local edit to its old target.
 */
function refuseConflicts(
  checkout: string,
  local: readonly { path: string }[],
  views: { base: DefinitionView; mergeBase: DefinitionView; worktree: DefinitionView },
  at: { mergeBase: string; commit: string; ref: string },
  prefix: string
): void {
  const conflicts = local.filter(
    ({ path }) =>
      !sameEntry(views.base.get(path), views.mergeBase.get(path)) &&
      !sameEntry(views.worktree.get(path), views.base.get(path))
  );
  if (conflicts.length === 0) return;
  const lines = conflicts.map(
    ({ path }) =>
      `  ${path.slice(prefix.length)}: uncommitted in ${checkout}, and changed on ${at.ref} between ` +
      `${short(at.mergeBase)} and ${short(at.commit)}`
  );
  // An explicit source takes its settings by this same rule, so it is no way out for them.
  const sourceHelps = !conflicts.some(({ path }) => isPackSettingsFile(path.slice(prefix.length)));
  throw new DefinitionSourceError(
    `Cannot start: definition files changed both in the checkout and on the base branch:\n${lines.join('\n')}\n` +
      `Bring the checkout up to date with ${at.ref} and reapply the change, or discard it, then ` +
      'start again. Committing it does not help: only uncommitted files are laid on the base ' +
      'branch.' +
      (sourceHelps
        ? " To run the checkout as it is, name it as the run's source with " +
          'archon workflow try --source <checkout>, or launch.discoveryCwd.'
        : '')
  );
}

/** Read a view, translating a submodule that lacks a commit into a refused start. */
async function readView<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof DefinitionViewError)
      throw new DefinitionSourceError(error.message, { cause: error });
    throw error;
  }
}

/** What a binding's definitions need to know about the registered project it launches in. */
export type DefinitionsProject = Pick<
  Codebase,
  'id' | 'kind' | 'name' | 'default_cwd' | 'default_branch' | 'repository_url' | 'storage_key'
>;

type BindingLaunch = Pick<ResourceStartBindingIntent['launch'], 'discoveryCwd' | 'isolation'>;

/**
 * Where a binding start reads its definitions: a directory as it is, or base plus local.
 * `settings` is set when the directory is a source outside the project's own rule, and says
 * where its run's pack settings are composed from.
 */
export type BindingDefinitionsPlan =
  | {
      kind: 'directory';
      root: string;
      definitions: RunDefinitions;
      settings?: LayeredDefinitionsInput;
    }
  | { kind: 'base'; input: LayeredDefinitionsInput };

/**
 * The one rule a binding start and the checks of its binding share. An explicit
 * `discoveryCwd` is read as it is, and its run's pack settings come from the project by the
 * rule below, unless the run works in place. A folder project or an in-place binding reads its
 * checkout. Anything else reads the base branch with the checkout's uncommitted changes
 * on top: the item's landing branch when it records one, else the binding's base, else
 * the registered project's default branch. A base's remote is read as the binding's run-as
 * user (`remoteReadIdentity`), which each caller adds to `input`.
 */
export function bindingDefinitionsPlan(
  launch: BindingLaunch,
  cwd: string,
  project: DefinitionsProject | null,
  landing: string | undefined
): BindingDefinitionsPlan {
  const inPlace = project?.kind === 'folder' || launch.isolation.kind === 'in-place';
  const input: LayeredDefinitionsInput = {
    checkout: cwd,
    repoPath: project?.default_cwd ?? cwd,
    baseOverride:
      landing ?? (launch.isolation.kind === 'worktree' ? launch.isolation.baseOverride : undefined),
    defaultBranch: project?.default_branch?.trim() || undefined,
    ...(project === null ? {} : { project: { id: project.id, name: project.name } }),
  };
  if (launch.discoveryCwd !== undefined) {
    const root = resolve(launch.discoveryCwd);
    const directory = { kind: 'directory', root, definitions: { from: 'source', root } } as const;
    return inPlace ? directory : { ...directory, settings: input };
  }
  if (inPlace)
    return { kind: 'directory', root: cwd, definitions: { from: 'checkout', checkout: cwd } };
  return { kind: 'base', input };
}

export interface BindingDefinitionsDeps extends Pick<WorkflowDeps, 'loadConfig'> {
  /** The registered project at a launch path, or null when none is registered there. */
  projectOf: (cwd: string) => Promise<DefinitionsProject | null>;
  /** Whether a binding's run-as user is known here (`knownUserIn`), as its start asks. */
  isKnownUser: IsKnownUser;
  /**
   * What a binding's run-as user's GitHub identity is resolved with, as its start resolves it.
   * Called only when a base is read, once per operation, so it may start a host.
   */
  githubDeps: () => WorkflowGithubDeps | Promise<WorkflowGithubDeps>;
  /**
   * Reads shared by one operation that checks many bindings (`withOneDefinitionsRead`): each
   * base is fetched and each tree discovered once per identity that reads it, not per binding.
   * Absent, every check reads afresh, as a start does.
   */
  definitionsReads?: Map<string, Promise<unknown>>;
}

/**
 * `deps` for one operation that checks many bindings, such as `trigger check` or the graph
 * read: bindings that read the same definitions as the same GitHub identity share one fetch
 * and one discovery. The map lives only as long as the operation, so a later operation reads
 * the base as it is then.
 */
export function withOneDefinitionsRead<T extends BindingDefinitionsDeps>(deps: T): T {
  if (deps.definitionsReads) return deps;
  const reads = new Map<string, Promise<unknown>>();
  // Each binding names its checkout; resolving it is a git call, so one per checkout.
  const shared: T = {
    ...deps,
    definitionsReads: reads,
    projectOf: oncePerCheckout(deps.projectOf),
  };
  const keyOf = (deps as { projectKeyOf?: (cwd: string) => Promise<string | null> }).projectKeyOf;
  if (keyOf)
    (shared as { projectKeyOf?: (cwd: string) => Promise<string | null> }).projectKeyOf =
      oncePerCheckout(keyOf);
  return shared;
}

/** `read()` once per key within the operation `deps` belongs to, or every time without one. */
function readOnce<T>(
  deps: BindingDefinitionsDeps,
  key: string,
  read: () => Promise<T>
): Promise<T> {
  const reads = deps.definitionsReads;
  if (!reads) return read();
  const known = reads.get(key) as Promise<T> | undefined;
  if (known) return known;
  const started = read();
  reads.set(key, started);
  return started;
}

/** What `discoverBindingWorkflows` reads of a file and its binding. */
type CheckedBinding = Pick<OnBindingFile, 'file' | 'pack'> & {
  binding: Pick<ResourceStartBindingIntent, 'runAsUserId'> & {
    launch: BindingLaunch & Pick<ResourceStartBindingIntent['launch'], 'cwd' | 'workflowName'>;
  };
};

/**
 * The workflows a binding's start would run, discovered by {@link bindingDefinitionsPlan}:
 * the binding's base, else the registered project's default branch, as fetched now by the
 * binding's run-as user, with the checkout's uncommitted changes on top. An explicit source
 * is read as it is, and its run's pack settings are composed as the start composes them.
 *
 * A binding its starts refuse (`bindingRefusal`) comes back refused before anything is read, so
 * no one is told to give an unknown run-as user access to the remote.
 *
 * A checkout outside git with no registered project is read as it is. When the base
 * cannot be composed and the workflow the binding starts pins itself in place, the
 * checkout is read as it is, as its start reads it. Any other composition failure comes
 * back as the problem, as does a run-as identity that cannot be resolved; nothing falls
 * back to the checkout or to the credential of the process that checks.
 */
export async function discoverBindingWorkflows(
  file: CheckedBinding,
  deps: BindingDefinitionsDeps
): Promise<{ discovered: WorkflowLoadResult } | { refused: BindingCheck }> {
  const { runAsUserId, launch } = file.binding;
  const refusal = await bindingRefusal(file.binding, deps.isKnownUser, file);
  if (refusal !== null) return { refused: { problems: [refusal.problem], fix: refusal.fix } };
  const discover = async (root: string): Promise<WorkflowLoadResult> => {
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    return discoverWorkflowsWithConfig(root, deps.loadConfig);
  };
  const discoverOnce = (root: string): Promise<WorkflowLoadResult> =>
    readOnce(deps, `directory:${root}`, () => discover(root));
  const project = await deps.projectOf(launch.cwd);
  if (!project && !(await readOnce(deps, `git:${launch.cwd}`, () => insideGit(launch.cwd))))
    return { discovered: await discoverOnce(launch.discoveryCwd ?? launch.cwd) };
  const plan = bindingDefinitionsPlan(launch, launch.cwd, project, undefined);
  const asItIs = plan.kind === 'directory' ? plan.root : launch.cwd;
  const fromCheckout = async (): Promise<{ discovered: WorkflowLoadResult }> => ({
    discovered: await discoverOnce(asItIs),
  });
  const layers = plan.kind === 'directory' ? plan.settings : plan.input;
  if (layers === undefined) return await fromCheckout();
  // Resolved before the read, as the start does, so a failure never reaches the fallback to
  // the checkout.
  let identity: RemoteReadIdentity;
  try {
    identity = await runAsIdentity(project, runAsUserId, deps);
  } catch (error) {
    return {
      refused: {
        problems: [
          `The GitHub credential to read the base branch as run-as user '${runAsUserId}' could not be resolved: ${redactKnownSecrets((error as Error).message)}`,
        ],
        fix: 'fix why the GitHub credential could not be resolved, then check again',
      },
    };
  }
  // `none` is the install's own access, the same for every user. The key holds no credential.
  const readsAs = identity.user === 'none' ? null : runAsUserId;
  const input = { ...layers, remoteIdentity: async () => identity };
  const layersKey = JSON.stringify([layers, readsAs]);
  const fromBase = async (): Promise<{ discovered: WorkflowLoadResult }> => {
    if (plan.kind === 'base')
      return {
        discovered: await readOnce(deps, `base:${layersKey}`, () =>
          withLayeredDefinitions(input, composed => discover(composed.root))
        ),
      };
    // The start freezes the project's settings beside this source, so it is refused when they
    // cannot be composed.
    await readOnce(deps, `settings:${layersKey}`, () =>
      withBasePackSettings(input, async () => undefined)
    );
    return await fromCheckout();
  };
  try {
    return await readBindingDefinitions(launch, fromBase, fromCheckout);
  } catch (error) {
    if (!(error instanceof DefinitionSourceError)) throw error;
    return {
      refused: {
        problems: [error.message],
        ...(remoteWasUnreadable(error) ? { fix: unreadableRemoteFix(identity, runAsUserId) } : {}),
      },
    };
  }
}

/** Who a start of a binding in `project` reads its remote as, resolved once per operation. */
function runAsIdentity(
  project: DefinitionsProject | null,
  runAsUserId: string,
  deps: BindingDefinitionsDeps
): Promise<RemoteReadIdentity> {
  return readOnce(
    deps,
    `identity:${JSON.stringify([project?.id ?? null, runAsUserId])}`,
    async () => {
      const github = await readOnce(deps, 'github', async () => deps.githubDeps());
      return remoteReadIdentity(github, project, runAsUserId);
    }
  );
}

/**
 * Which definitions a binding start on the base branch reads, the one rule its start and its
 * check share: the base's (`fromBase`), unless the workflow it starts pins itself in place
 * there, or the base cannot be composed and the checkout's copy pins itself in place. An
 * in-place run's checkout is its one commit, so then it reads the checkout as it is
 * (`fromCheckout`). A checkout copy that would get a worktree after the base's pinned itself
 * in place is refused: its isolation is decided from that copy, and a worktree run must not
 * read checkout-only definitions. A read not returned is handed to `dispose`.
 */
export async function readBindingDefinitions<T extends { discovered: WorkflowLoadResult }>(
  launch: Pick<ResourceStartBindingIntent['launch'], 'workflowName' | 'discoveryCwd'>,
  fromBase: () => Promise<T>,
  fromCheckout: () => Promise<T>,
  dispose: (read: T) => Promise<void> = async () => undefined
): Promise<T> {
  let base: T;
  try {
    base = await fromBase();
  } catch (error) {
    if (!(error instanceof DefinitionSourceError)) throw error;
    const live = await fromCheckout();
    if (startsPinnedInPlace(launch, live.discovered)) return live;
    await dispose(live);
    throw error;
  }
  if (!startsPinnedInPlace(launch, base.discovered)) return base;
  await dispose(base);
  const live = await fromCheckout();
  if (startsPinnedInPlace(launch, live.discovered)) return live;
  await dispose(live);
  throw new DefinitionSourceError(
    `Workflow '${launch.workflowName}' runs in place on the base branch, but the checkout's copy ` +
      'does not; its start is refused. Bring the checkout up to date with the base branch, or ' +
      'name a source with launch.discoveryCwd.'
  );
}

/** Whether the workflow a binding starts, as `discovered` holds it, pins itself in place. */
export function startsPinnedInPlace(
  launch: Pick<ResourceStartBindingIntent['launch'], 'workflowName'>,
  discovered: WorkflowLoadResult
): boolean {
  const started = selectStartedWorkflow(launch, discovered);
  return 'workflow' in started && started.workflow.worktree?.enabled === false;
}

export async function insideGit(cwd: string): Promise<boolean> {
  try {
    return (await git(cwd, ['rev-parse', '--is-inside-work-tree'])).trim() === 'true';
  } catch {
    // Not a repository: a folder project, which runs in place on what is there.
    return false;
  }
}

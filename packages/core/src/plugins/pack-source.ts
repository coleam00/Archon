/**
 * Where a workflow pack's files come from: one commit fetched from GitHub, or a folder on this
 * machine as it is now. Both become a tree in a private Git repository, so one set of checks
 * decides what a pack may hold. `archon plugin check`, `add` and `update`, and the update answer
 * of `list` and the console, all read a pack through here.
 */
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { execFileAsync, GitFailure } from '@archon/git';
import { withoutRepositorySelectors } from '@archon/git/archon-commit';
import {
  describeIssues,
  type FolderPackReceipt,
  PLUGIN_MANIFEST_FILE,
  type PluginManifest,
  pluginManifestSchema,
  type WorkflowPackManifest,
  workflowPackManifestSchema,
} from '@archon/plugin-manifest';
import { readPackWorkflowFolders } from '@archon/workflows/pack-layout';
import { liveFiles } from '@archon/workflows/workflow-files';
import { assertCompatible, type PluginEnvironment } from './common';
import type { PluginRef } from './source';

/**
 * Git with no prompts: a missing or private repository fails instead of waiting for input.
 * It never follows an inherited `GIT_DIR` or `GIT_INDEX_FILE`, which a git hook exports, so
 * run from one it cannot write to the repository being committed.
 */
async function git(
  args: string[],
  { env, cwd, input }: { env?: NodeJS.ProcessEnv; cwd?: string; input?: string } = {}
): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    timeout: 300_000,
    maxBuffer: 256 * 1024 * 1024,
    env: { ...withoutRepositorySelectors(process.env), GIT_TERMINAL_PROMPT: '0', ...env },
    ...(cwd === undefined ? {} : { cwd }),
    ...(input === undefined ? {} : { input }),
  });
  return stdout;
}

/** A workflow pack's files in a private repository, listed but not yet checked or written out. */
interface PackSnapshot {
  gitDir: string;
  /** What Git reads the files from: the fetched commit, or the tree written from a folder. */
  treeish: string;
  /** The plugin directory inside it, `''` or ending in `/`: listed, checked and written. */
  prefix: string;
  /** The tree's own `archon-plugin.json`: discovery reads this file, so it is the one checked. */
  manifest: WorkflowPackManifest;
  /** Every file of the plugin, relative to its root. */
  files: ReadonlySet<string>;
}

/** A new bare repository that stores and writes file contents exactly as they are. */
async function initGitDir(gitDir: string): Promise<void> {
  await git(['init', '--bare', '-q', gitDir]);
  // `info/attributes` outranks every other attributes source, including a
  // `.gitattributes` inside the pack: no end-of-line conversion, `$Id$` expansion,
  // filter driver or re-encoding touches the checkout, so the installed bytes are the
  // committed bytes on every machine.
  await mkdir(join(gitDir, 'info'), { recursive: true });
  await writeFile(
    join(gitDir, 'info', 'attributes'),
    '* -text -ident -filter -working-tree-encoding\n'
  );
}

/** Fetch `tag`, or the default branch head, at depth 1 into a new bare repository; returns its commit. */
async function fetchCommit(
  gitDir: string,
  remote: string,
  tag: string | undefined
): Promise<string> {
  await initGitDir(gitDir);
  try {
    await git([
      '--git-dir',
      gitDir,
      'fetch',
      '--depth',
      '1',
      '--no-tags',
      remote,
      tag ? `refs/tags/${tag}` : 'HEAD',
    ]);
  } catch (error) {
    throw new Error(`Could not fetch ${tag ?? 'HEAD'} of ${remote}: ${(error as Error).message}`);
  }
  return (await git(['--git-dir', gitDir, 'rev-parse', '--verify', 'FETCH_HEAD^{commit}'])).trim();
}

/** One `ls-tree -z` record as a path relative to the plugin directory, refused unless a pack can hold it. */
function packFile(id: string, record: string, prefix: string): string {
  const tab = record.indexOf('\t');
  const [mode] = record.slice(0, tab).split(' ');
  const relative = record.slice(tab + 1).slice(prefix.length);
  if (relative.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`Refusing ${id}: "${relative}" escapes the plugin directory`);
  }
  if (/[\\:]/.test(relative)) {
    throw new Error(
      `Refusing ${id}: "${relative}" contains \\ or :, which Windows reads as path syntax`
    );
  }
  // Regular files only, by git mode: 120000 is a symlink, 160000 a submodule.
  if (mode !== '100644' && mode !== '100755') {
    const kind =
      mode === '120000' ? 'symlink' : mode === '160000' ? 'submodule' : `git mode ${mode}`;
    throw new Error(
      `Refusing ${id}: "${relative}" is a ${kind}; a workflow pack may contain only regular files`
    );
  }
  return relative;
}

async function listPackFiles(
  id: string,
  gitDir: string,
  treeish: string,
  prefix: string
): Promise<Set<string>> {
  const listing = await git([
    '--git-dir',
    gitDir,
    'ls-tree',
    '-r',
    '-z',
    '--full-tree',
    treeish,
    ...(prefix ? ['--', prefix] : []),
  ]);
  return new Set(
    listing
      .split('\0')
      .filter(record => record)
      .map(record => packFile(id, record, prefix))
  );
}

/**
 * The raw manifest read that chose this path was at the resolved commit; the fetched
 * commit's own manifest is the one installed, and it must still describe a pack.
 */
async function readPackManifest(
  id: string,
  gitDir: string,
  treeish: string,
  prefix: string
): Promise<WorkflowPackManifest> {
  const manifestPath = `${treeish}:${prefix}${PLUGIN_MANIFEST_FILE}`;
  let raw: unknown;
  try {
    raw = JSON.parse(await git(['--git-dir', gitDir, 'cat-file', 'blob', manifestPath]));
  } catch (error) {
    throw new Error(`Refusing ${id}: cannot read ${manifestPath}: ${(error as Error).message}`);
  }
  const parsed = workflowPackManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `Refusing ${id}: ${manifestPath} is not a workflow pack manifest: ${describeIssues(parsed.error)}`
    );
  }
  return parsed.data;
}

/**
 * Fetch the tag, or the default branch head, at depth 1 into a private repository and
 * read the plugin directory out of that one commit. Fetching by ref name needs no
 * server support for fetching an arbitrary commit; the commit it returns is the one
 * installed, so nothing afterwards can mix revisions.
 *
 * Refuses, by path, every entry the pack could not hold faithfully: a symlink or
 * submodule, a `..` or empty segment, and a name containing `\` or `:`, which Windows
 * reads as path syntax (git itself writes such names verbatim on other platforms).
 * Only the plugin directory is listed, so the rest of the repository never matters.
 */
export async function fetchPack(
  ref: PluginRef,
  tag: string | undefined,
  staging: string,
  env: PluginEnvironment
): Promise<PackSnapshot & { commit: string }> {
  const remote = `${env.githubUrl ?? 'https://github.com'}/${ref.owner}/${ref.repo}.git`;
  const gitDir = join(staging, 'repo.git');
  const commit = await fetchCommit(gitDir, remote, tag);
  const prefix = ref.path.length > 0 ? `${ref.path.join('/')}/` : '';
  const files = await listPackFiles(ref.id, gitDir, commit, prefix);
  const manifest = await readPackManifest(ref.id, gitDir, commit, prefix);
  return { gitDir, commit, treeish: commit, prefix, manifest, files };
}

/** Proves the tree is the pack its manifest describes before anything is written. */
function assertPackTree(
  id: string,
  manifest: WorkflowPackManifest,
  files: ReadonlySet<string>
): void {
  if (manifest.document !== undefined && !files.has(manifest.document))
    throw new Error(
      `Refusing ${id}: document names ${manifest.document}, which is not in the pack`
    );
  for (const [name, path] of Object.entries(manifest.entrypoints)) {
    if (!files.has(path)) {
      throw new Error(
        `Refusing ${id}: entrypoint "${name}" names ${path}, which is not in the pack`
      );
    }
  }
  const { skill } = manifest;
  if (skill && !files.has(`${skill.path}/SKILL.md`)) {
    throw new Error(
      `Refusing ${id}: skill "${skill.name}" names ${skill.path}, which has no SKILL.md`
    );
  }
}

/**
 * Each entrypoint is the one YAML of a workflow folder, and each declared group is sound, as
 * discovery will read the installed tree: the pack layout decides which folders are
 * workflow folders.
 */
async function assertEntrypointFolders(
  id: string,
  manifest: WorkflowPackManifest,
  tree: string
): Promise<void> {
  const listing = await readPackWorkflowFolders(liveFiles, tree, id);
  if ('error' in listing) throw new Error(`Refusing ${id}: ${listing.error.error}`);
  // A declared group the tree breaks (missing, or holding YAML of its own) is refused
  // whether or not an entrypoint sits in it, as local validation reports it.
  for (const entry of listing.folders) {
    if (entry.kind === 'error' && listing.groups.includes(entry.folder))
      throw new Error(`Refusing ${id}: ${entry.error.error}`);
  }
  for (const [name, path] of Object.entries(manifest.entrypoints)) {
    const folder = posix.dirname(path);
    const entry = listing.folders.find(listed => listed.folder === folder);
    if (entry?.kind === 'workflow' && entry.filename === posix.basename(path)) continue;
    const reason =
      entry?.kind === 'error'
        ? entry.error.error
        : `${folder} is not a workflow folder of the pack`;
    throw new Error(`Refusing ${id}: entrypoint "${name}" names ${path}: ${reason}`);
  }
}

/** Check a pack and write its plugin directory under `staging`; returns that tree. */
export async function stagePackTree(
  id: string,
  { gitDir, treeish, prefix, manifest, files }: PackSnapshot,
  staging: string
): Promise<string> {
  assertPackTree(id, manifest, files);
  // Git writes the plugin directory, with its executable bits, from the one revision.
  const stagedTree = join(staging, 'tree');
  const index = { env: { GIT_INDEX_FILE: join(staging, 'index') } };
  await git(['--git-dir', gitDir, 'read-tree', `${treeish}:${prefix}`], index);
  await mkdir(stagedTree);
  await git(['--git-dir', gitDir, '--work-tree', stagedTree, 'checkout-index', '-a'], index);
  await assertEntrypointFolders(id, manifest, stagedTree);
  return stagedTree;
}

/** `check` in a temporary directory that is removed afterwards. */
export async function inTemporaryDirectory<T>(check: (staging: string) => Promise<T>): Promise<T> {
  const staging = await mkdtemp(join(tmpdir(), 'archon-plugin-check-'));
  try {
    return await check(staging);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/**
 * Fetch a published pack and refuse what an install would, short of what depends on this
 * machine's other installs. Installs nothing.
 */
export async function verifyPublishedPack(
  ref: PluginRef,
  tag: string | undefined,
  env: PluginEnvironment
): Promise<{ commit: string; manifest: WorkflowPackManifest }> {
  return inTemporaryDirectory(async staging => {
    const pack = await fetchPack(ref, tag, staging, env);
    await stagePackTree(ref.id, pack, staging);
    return { commit: pack.commit, manifest: pack.manifest };
  });
}

/** The manifest in a folder on this machine, of any kind of plugin. */
export async function readFolderManifest(folder: string): Promise<PluginManifest> {
  if (!(await isDirectory(folder))) throw new Error(`There is no folder at ${folder}`);
  const file = join(folder, PLUGIN_MANIFEST_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read ${file}: ${(error as Error).message}`, { cause: error });
  }
  const parsed = pluginManifestSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid ${file}: ${describeIssues(parsed.error)}`);
  return parsed.data;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

/**
 * What a plugin in a folder installs as, or why a folder install refuses it whatever its files
 * hold. A folder has no GitHub location, so the manifest's `owner` is the only owner it has.
 */
export function folderIdentity(
  manifest: PluginManifest
): { id: string; owner: string } | { refusal: string } {
  if (manifest.kind !== 'workflow-pack')
    return {
      refusal: `Only a workflow pack installs from a folder. A ${manifest.kind} plugin installs from its GitHub release; once that is published, check it with: archon plugin check <owner/repo[/path]>`,
    };
  const { owner, name } = manifest;
  if (owner === undefined)
    return {
      refusal: `A pack installs from a folder as <owner>/${name}, and ${PLUGIN_MANIFEST_FILE} names no owner. Add "owner": "<your GitHub name>" to it`,
    };
  return { id: `${owner}/${name}`, owner };
}

/** A pack folder as it was at one moment, checked and written out as an install would hold it. */
export interface StagedFolderPack {
  /** `<owner>/<name>`, as the manifest spells it. */
  id: string;
  owner: string;
  manifest: WorkflowPackManifest;
  /** The Git tree id of the pack's files. */
  digest: string;
  tree: string;
}

/**
 * Take in a pack folder with the refusals of a published pack. A temporary repository under
 * `staging` holds what a commit of the folder would hold, so Git decides what is ignored, a
 * symlink or a submodule, as it does for the published pack. The folder's own repository is
 * only read. In a folder outside Git, the `.gitignore` files in it decide.
 */
export async function stagePackFolder(folder: string, staging: string): Promise<StagedFolderPack> {
  // Before Git takes in the files: what no snapshot would change is refused by its own reason.
  const declared = folderIdentity(await readFolderManifest(folder));
  if ('refusal' in declared) throw new Error(`Refusing ${folder}: ${declared.refusal}`);
  const gitDir = join(staging, 'repo.git');
  await initGitDir(gitDir);
  const { treeish, prefix } = await snapshotFolder(folder, gitDir);
  const files = await listPackFiles(folder, gitDir, treeish, prefix);
  const manifest = await readPackManifest(folder, gitDir, treeish, prefix);
  // The snapshot's own manifest is the one installed, so it names the pack.
  const identity = folderIdentity(manifest);
  if ('refusal' in identity) throw new Error(`Refusing ${folder}: ${identity.refusal}`);
  const tree = await stagePackTree(folder, { gitDir, treeish, prefix, manifest, files }, staging);
  const digest = prefix
    ? (await git(['--git-dir', gitDir, 'rev-parse', `${treeish}:${prefix.slice(0, -1)}`])).trim()
    : treeish;
  return { ...identity, manifest, digest, tree };
}

/** Write `folder`, with the repository it is in, into `gitDir`; returns the tree. */
async function snapshotFolder(
  folder: string,
  gitDir: string
): Promise<Pick<PackSnapshot, 'treeish' | 'prefix'>> {
  const repository = await readRepository(folder);
  const root = repository?.root ?? folder;
  const work = ['--git-dir', gitDir, '--work-tree', root];
  if (repository === undefined) {
    await git([...work, 'add', '.'], { cwd: root });
  } else {
    // The folder's own index first: it holds what the disk may not show, such as a
    // submodule that is not checked out. Then the working files over it.
    await git([...work, 'update-index', '-z', '--index-info'], { input: repository.index });
    // With no names, `add --all` would take in everything, also what is ignored.
    if (repository.paths.length > 0) {
      await git(
        [...work, 'add', '--all', '--force', '--pathspec-from-file=-', '--pathspec-file-nul'],
        {
          cwd: root,
          env: { GIT_LITERAL_PATHSPECS: '1' },
          input: repository.paths.map(path => `${path}\0`).join(''),
        }
      );
    }
  }
  return {
    treeish: (await git([...work, 'write-tree'])).trim(),
    prefix: repository?.prefix ?? '',
  };
}

/**
 * Stage what an update of `installed` would install, from the folder its receipt names. Every
 * reason that update has to refuse is thrown here, so `list --updates` reports the same one.
 */
export async function stageFolderUpdate(
  { id, folder: { path } }: FolderPackReceipt,
  staging: string,
  archonVersion: string
): Promise<StagedFolderPack> {
  if (!(await isDirectory(path)))
    throw new Error(
      `The folder ${path} is no longer there. The installed ${id} still runs. To install it from another folder: archon plugin remove ${id}, then archon plugin add <folder>`
    );
  const staged = await stagePackFolder(path, staging);
  if (staged.id !== id)
    throw new Error(
      `The folder ${path} now holds ${staged.id}, not ${id}. To install that instead: archon plugin remove ${id}, then archon plugin add <folder>`
    );
  assertCompatible(id, staged.manifest, archonVersion);
  return staged;
}

/** What the repository `folder` is in holds of it: undefined outside Git. */
async function readRepository(folder: string): Promise<
  | {
      root: string;
      /** `folder` from the root, `''` or ending in `/`. */
      prefix: string;
      /** Its index entries, as `update-index --index-info` reads them. */
      index: string;
      /** Its tracked files, and the untracked ones that are not ignored. */
      paths: string[];
    }
  | undefined
> {
  const inside = (...args: string[]): Promise<string> => git(args, { cwd: folder });
  let root: string;
  try {
    root = (await inside('rev-parse', '--show-toplevel')).trim();
  } catch (error) {
    // A repository Git will not read is not "outside Git": its index and ignore rules decide.
    if (error instanceof GitFailure && error.kind === 'not_repository') return undefined;
    throw error;
  }
  const names = ['-z', '--full-name'];
  const listed = await inside('ls-files', ...names, '--cached', '--others', '--exclude-standard');
  return {
    root,
    prefix: (await inside('rev-parse', '--show-prefix')).trim(),
    index: await inside('ls-files', ...names, '--stage'),
    // A nested repository is listed with a slash at its end.
    paths: listed
      .split('\0')
      .filter(Boolean)
      .map(path => path.replace(/\/$/, '')),
  };
}

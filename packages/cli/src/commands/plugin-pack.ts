/**
 * Install a `workflow-pack` plugin: the tag, or the default branch head, is fetched
 * with git at depth 1 and the plugin directory of that commit becomes one installed
 * tree that workflow discovery reads.
 */
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { execFileAsync, GitFailure } from '@archon/git';
import { withoutRepositorySelectors } from '@archon/git/archon-commit';
import { replaceFileAsync } from '@archon/paths/replace-file';
import {
  describeIssues,
  PLUGIN_MANIFEST_FILE,
  pluginReceiptSchema,
  type PluginReceipt,
  type WorkflowPackReceipt,
  type WorkflowPackManifest,
  workflowPackManifestSchema,
} from '@archon/plugin-manifest';
import { packTreePath, receiptPath } from '@archon/plugin-manifest/store';
import { readPackWorkflowFolders } from '@archon/workflows/pack-layout';
import { liveFiles } from '@archon/workflows/workflow-files';
import type { PluginRef, resolveSource } from '@archon/core/plugins/source';
import { assertCompatible, stagingName, type PluginEnvironment } from '@archon/core/plugins/common';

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

/** A workflow pack at one commit, fetched and checked but not yet written anywhere readers look. */
interface FetchedPack {
  gitDir: string;
  commit: string;
  /** The plugin directory inside the commit, `''` or ending in `/`: listed, checked and written. */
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
  commit: string,
  prefix: string
): Promise<Set<string>> {
  const listing = await git([
    '--git-dir',
    gitDir,
    'ls-tree',
    '-r',
    '-z',
    '--full-tree',
    commit,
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
  commit: string,
  prefix: string
): Promise<WorkflowPackManifest> {
  const manifestPath = `${commit}:${prefix}${PLUGIN_MANIFEST_FILE}`;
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
async function fetchPack(
  ref: PluginRef,
  tag: string | undefined,
  staging: string,
  env: PluginEnvironment
): Promise<FetchedPack> {
  const remote = `${env.githubUrl ?? 'https://github.com'}/${ref.owner}/${ref.repo}.git`;
  const gitDir = join(staging, 'repo.git');
  const commit = await fetchCommit(gitDir, remote, tag);
  const prefix = ref.path.length > 0 ? `${ref.path.join('/')}/` : '';
  const files = await listPackFiles(ref.id, gitDir, commit, prefix);
  const manifest = await readPackManifest(ref.id, gitDir, commit, prefix);
  return { gitDir, commit, prefix, manifest, files };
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

/** Check a fetched pack and write its plugin directory under `staging`; returns that tree. */
async function stagePackTree(
  id: string,
  { gitDir, commit, prefix, manifest, files }: FetchedPack,
  staging: string
): Promise<string> {
  assertPackTree(id, manifest, files);
  // Git writes the plugin directory, with its executable bits, from the one commit.
  const stagedTree = join(staging, 'tree');
  const index = { env: { GIT_INDEX_FILE: join(staging, 'index') } };
  await git(['--git-dir', gitDir, 'read-tree', `${commit}:${prefix}`], index);
  await mkdir(stagedTree);
  await git(['--git-dir', gitDir, '--work-tree', stagedTree, 'checkout-index', '-a'], index);
  await assertEntrypointFolders(id, manifest, stagedTree);
  return stagedTree;
}

/** `check` in a temporary directory that is removed afterwards. */
async function inTemporaryDirectory<T>(check: (staging: string) => Promise<T>): Promise<T> {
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

/**
 * The same refusals for a pack folder on disk. A temporary repository takes in what a commit
 * of the folder would hold, so Git decides what is ignored, a symlink or a submodule, as it
 * does for the published pack. The folder's own repository is only read. In a folder outside
 * Git, the `.gitignore` files in it decide.
 */
export async function verifyPackFolder(folder: string): Promise<void> {
  await inTemporaryDirectory(async staging => {
    const gitDir = join(staging, 'repo.git');
    await initGitDir(gitDir);
    const repository = await readRepository(folder);
    const root = repository?.root ?? folder;
    const prefix = repository?.prefix ?? '';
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
    const commit = (await git([...work, 'write-tree'])).trim();
    const files = await listPackFiles(folder, gitDir, commit, prefix);
    const manifest = await readPackManifest(folder, gitDir, commit, prefix);
    await stagePackTree(folder, { gitDir, commit, prefix, manifest, files }, staging);
  });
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

export async function installPack(
  ref: PluginRef,
  source: Extract<Awaited<ReturnType<typeof resolveSource>>, { kind: 'workflow-pack' }>,
  receipts: PluginReceipt[],
  previous: WorkflowPackReceipt | undefined,
  env: PluginEnvironment
): Promise<void> {
  const { tag } = source;
  const receiptFile = receiptPath(env.pluginsDir, ref.id);
  const writeReceipt = async (receipt: PluginReceipt): Promise<void> => {
    await mkdir(dirname(receiptFile), { recursive: true });
    await replaceFileAsync(
      receiptFile,
      `${JSON.stringify(pluginReceiptSchema.parse(receipt), null, 2)}\n`
    );
  };

  // The installed commit again: its tree already holds these bytes. Settled without a
  // fetch, and without replacing the tree, which would briefly leave the receipt
  // pointing at no tree. Only a different tag label changes, in the receipt.
  // The range is still checked, so an update that installs nothing tells the operator
  // the pack is outside this Archon's range, as a forge update does.
  const settleSameCommit = async (
    commit: string,
    manifest: WorkflowPackManifest
  ): Promise<boolean> => {
    if (previous?.commit !== commit) return false;
    assertCompatible(`${ref.id}@${tag ?? commit}`, manifest, env.archonVersion);
    if (previous.tag === tag) {
      console.log(`${ref.id} is already at ${tag ?? 'the default branch head'} (commit ${commit})`);
      return true;
    }
    await writeReceipt({
      schemaVersion: 1,
      id: previous.id,
      manifest: previous.manifest,
      ...(tag ? { tag } : {}),
      commit,
      installedAt: new Date().toISOString(),
    });
    console.log(
      `Updated ${ref.id}: ${previous.tag ?? 'default branch'} -> ${tag ?? 'default branch'} (commit ${commit}); files unchanged`
    );
    return true;
  };
  if (await settleSameCommit(source.commit, source.manifest)) return;

  // Everything fetched and checked lives here until the tree is renamed into place.
  const staging = join(env.pluginsDir, stagingName('pack'));
  await mkdir(staging, { recursive: true });
  try {
    const pack = await fetchPack(ref, tag, staging, env);
    const { commit, manifest } = pack;
    assertCompatible(`${ref.id}@${tag ?? commit}`, manifest, env.archonVersion);
    // `owner/plugin:entrypoint` is the public identity, so one owner cannot have
    // two installed packs with the same name. GitHub owners are case-insensitive.
    const clash = receipts.find(
      receipt =>
        receipt.id !== ref.id &&
        receipt.manifest.kind === 'workflow-pack' &&
        receipt.manifest.name === manifest.name &&
        receipt.id.split('/')[0].toLowerCase() === ref.owner.toLowerCase()
    );
    if (clash) {
      throw new Error(
        `${ref.id} and ${clash.id} are both workflow packs named ${ref.owner}/${manifest.name}. Remove one first: archon plugin remove ${clash.id}`
      );
    }
    // The fetched commit is the one installed. If the ref moved back to the installed
    // commit between `ls-remote` and the fetch, the same rule applies.
    if (await settleSameCommit(commit, manifest)) return;
    const stagedTree = await stagePackTree(ref.id, pack, staging);

    const tree = packTreePath(env.pluginsDir, ref.id, commit);
    await mkdir(dirname(tree), { recursive: true });
    // No receipt points at this commit (settleSameCommit returned above), so a tree
    // here is left over from an interrupted install and nothing reads it.
    await rm(tree, { recursive: true, force: true });
    await rename(stagedTree, tree);
    // The receipt is written last, so a reader sees either the old complete tree or
    // the new one, never a receipt pointing at a partial tree. If it cannot be written,
    // the new tree has no owner; no receipt points at this commit, so removing it leaves
    // the previous install exactly as it was.
    try {
      await writeReceipt({
        schemaVersion: 1,
        id: ref.id,
        manifest,
        ...(tag ? { tag } : {}),
        commit,
        installedAt: new Date().toISOString(),
      });
    } catch (error) {
      await rm(tree, { recursive: true, force: true });
      throw error;
    }
    // Runs already started are unaffected: capture copied the bytes they run.
    if (previous) {
      await rm(packTreePath(env.pluginsDir, ref.id, previous.commit), {
        recursive: true,
        force: true,
      });
    }

    const at = `${tag ?? 'default branch'} (commit ${commit})`;
    console.log(
      previous
        ? `Updated ${ref.id}: ${previous.tag ?? 'default branch'} (commit ${previous.commit}) -> ${at}`
        : `Installed ${ref.id} from github.com/${ref.owner}/${ref.repo} ${at}`
    );
    for (const name of Object.keys(manifest.entrypoints)) {
      console.log(`  ${ref.owner}/${manifest.name}:${name}`);
    }
    console.log(`  These workflows and their scripts were published by ${ref.owner}.`);
    // Install writes nothing into a project; the operator adds the skill with a command.
    if (manifest.skill) {
      console.log(
        `  Ships the agent skill ${manifest.skill.name}. Add it to a project: archon skill add --pack ${ref.id}`
      );
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

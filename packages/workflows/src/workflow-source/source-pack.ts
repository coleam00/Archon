import { readFile, stat } from 'fs/promises';
import { dirname, join, relative } from 'path';
import * as archonPaths from '@archon/paths';
import {
  describeIssues,
  PLUGIN_MANIFEST_FILE,
  workflowPackManifestSchema,
  type WorkflowPackManifest,
} from '@archon/plugin-manifest';
import { hasGitMarker, runGit } from '../checkout-observation';
import { isReservedScopeDirName } from '../workflow-discovery/pack-layout';
import { liveFiles, type WorkflowFiles } from '../workflow-discovery/files';
import {
  liveSourceRoots,
  workflowSourceConfigFrom,
  type ConfigWithSourceSettings,
  type LiveWorkflowSourceRoots,
  type PackCopy,
} from './roots';
import { listTree, type TreeFile, type TreeListing } from './tree';
import { directoryPackFiles, isLookupResourcePath, scanPackLookup } from '../pack-files';

/**
 * A pack's own folder given as the workflow source: the folder whose root holds a
 * workflow-pack `archon-plugin.json`. It is read as one project-scope pack keyed by its
 * manifest `name`, as if it sat at `<source>/.archon/workflows/<name>/`, so a pack author
 * can run the pack without installing it or copying it into that layout. A run's capture
 * freezes the folder whole as its project root, so the frozen copy is read by this rule too.
 */
export interface SourcePackFolder {
  /** The manifest `name`: the pack's key in the project scope. */
  readonly name: string;
  /** The manifest `owner`, when it declares the pack's published `<owner>/<name>`. */
  readonly owner?: string;
  /** The folder itself, holding `archon-plugin.json`. */
  readonly dir: string;
  /** The manifest's entrypoints: public name by pack-relative workflow file path. */
  readonly entrypoints: Readonly<Record<string, string>>;
}

/** A source's pack manifest that was read and does not parse or is not a valid one. */
export class InvalidSourcePackError extends Error {
  override name = 'InvalidSourcePackError';
}

/**
 * A pack folder that also holds `.archon/workflows/<name>/` as a pack, as discovery reads
 * it: two copies of one pack.
 */
export class AmbiguousSourcePackError extends Error {
  constructor(
    readonly packName: string,
    manifestFile: string,
    nested: string
  ) {
    super(
      `${manifestFile} makes this source pack '${packName}', and it also holds a copy of that ` +
        `pack at ${nested}. Neither copy is loaded. Remove one, or point at a directory that holds only one.`
    );
    this.name = 'AmbiguousSourcePackError';
  }
}

/**
 * The workflow-pack `archon-plugin.json` in the source folder `dir`, or undefined when it holds
 * none or another kind's. Throws, naming the file, when it cannot be read or is invalid.
 */
export async function readWorkflowPackManifest(
  dir: string
): Promise<WorkflowPackManifest | undefined> {
  const file = join(dir, PLUGIN_MANIFEST_FILE);
  let text: string;
  try {
    text = await readFile(file, 'utf-8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw new Error(`Cannot read ${file}: ${(error as Error).message}`, { cause: error });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new InvalidSourcePackError(`Cannot read ${file}: ${(error as Error).message}`, {
      cause: error,
    });
  }
  // A provider or forge plugin checkout is not a pack; its source reads as before.
  if (typeof raw !== 'object' || raw === null || !('kind' in raw) || raw.kind !== 'workflow-pack')
    return undefined;
  const parsed = workflowPackManifestSchema.safeParse(raw);
  if (!parsed.success)
    throw new InvalidSourcePackError(`Invalid ${file}: ${describeIssues(parsed.error)}`);
  return parsed.data;
}

/**
 * The pack folder `dir` is, or null when its root has no plugin manifest or the manifest
 * is not a workflow pack. Every reader that maps a project source to its packs (discovery,
 * script discovery, `packDirectory`, the run capture, the console lookup), live or captured,
 * asks this, so they cannot disagree about what a pack folder is.
 *
 * Throws on an unreadable or invalid workflow-pack manifest, and when the folder also
 * holds `.archon/workflows/<name>/` that discovery reads as pack `<name>`: two copies of one
 * pack in one source is ambiguous, and picking one would run bytes the author did not choose.
 * A `defaults` or `fixtures` directory there is project data (`isReservedScopeDirName`),
 * not a copy, so a pack with either name still loads from its folder.
 */
export async function sourcePackFolder(
  dir: string,
  /**
   * What the workflow folder is read through when looking for the nested copy: discovery
   * passes its own, so a save judged over a proposed file sees the copy that file makes.
   */
  files: WorkflowFiles = liveFiles
): Promise<SourcePackFolder | null> {
  const manifest = await readWorkflowPackManifest(dir);
  if (manifest === undefined) return null;
  const { name, owner, entrypoints } = manifest;
  const [workflowFolder] = archonPaths.getWorkflowFolderSearchPaths();
  const nested = join(dir, workflowFolder, name);
  if (!isReservedScopeDirName(name) && (await holdsDirectory(files, nested)))
    throw new AmbiguousSourcePackError(name, join(dir, PLUGIN_MANIFEST_FILE), nested);
  return { name, dir, entrypoints, ...(owner !== undefined ? { owner } : {}) };
}

async function holdsDirectory(files: WorkflowFiles, path: string): Promise<boolean> {
  try {
    return await files.isDirectory(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

/**
 * `sourcePackFolder` for a reader that resolves a loaded pack's files (commands, scripts,
 * `$PACK_DIR`). A folder whose manifest fails to read is no pack to it: discovery reports
 * that failure as the pack's load error, so the pack never loads and nothing resolves its
 * files, while the project's other packs and workflows still resolve.
 */
export async function loadablePackFolder(dir: string): Promise<SourcePackFolder | null> {
  try {
    return await sourcePackFolder(dir);
  } catch {
    return null;
  }
}

/**
 * The files a run's capture freezes from `dir` when it is a pack folder, or null when it is
 * not one. That is what an install of the folder would hold: in a git checkout, the tracked
 * files plus untracked ones git does not ignore, so a root `.env`, `node_modules` or build
 * output stay out; outside git, the whole tree. In git, the pack lookup's resource files
 * are exactly the ones `scanPackLookup` finds, in their on-disk spelling, ignored or not:
 * so a run uses the prompt and schema live lookup picked, never a stale spelling git still
 * lists or a file the lookup refused. It never holds the folder's own `.archon/`,
 * whose source directories the capture freezes as for any project. The copy step drops
 * `.env` files from this listing as from every capture job.
 *
 * A manifest that does not read as a pack (invalid, or ambiguous with a nested copy)
 * freezes only the manifest, so the captured read reports the load error live discovery
 * reports, and the project's other workflows still start.
 *
 * A check of an explicit source reads the folder through this list too (`explicitSourceRoots`).
 */
export async function sourcePackFiles(
  dir: string,
  /** Absolute paths the pack lookup refuses, left out with everything below them. */
  skip: ReadonlySet<string> = new Set()
): Promise<TreeListing | null> {
  let pack: SourcePackFolder | null;
  try {
    pack = await sourcePackFolder(dir);
  } catch {
    // Discovery reports this same failure as a load error for the pack, from the copy.
    return listingOf(dir, [PLUGIN_MANIFEST_FILE], skip);
  }
  if (pack === null) return null;
  let relPaths: string[];
  if (hasGitMarker(dir)) {
    const lookup = await scanPackLookup(directoryPackFiles(dir));
    relPaths = [
      ...(await gitPackFiles(dir)).filter(path => !isLookupResourcePath(path, lookup.workflows)),
      ...lookup.found.map(file => file.packPath),
    ];
  } else {
    relPaths = (await listTree(dir, skip)).files.map(file => file.relPath);
  }
  return listingOf(
    dir,
    [...new Set(relPaths.map(path => join(path)))].filter(
      path => path.split(/[\\/]/)[0] !== '.archon'
    ),
    skip
  );
}

/**
 * Roots for checking a source an operator named (`--workflow-source`), under its own settings.
 * When it is a pack folder they carry the files a run of it copies, so a check does not pass a
 * workflow or script the run leaves out. Throws when Git cannot list the folder, as a run does.
 */
export async function explicitSourceRoots(
  source: string,
  loadConfig: (cwd: string) => Promise<ConfigWithSourceSettings>
): Promise<LiveWorkflowSourceRoots> {
  const roots = liveSourceRoots(source, workflowSourceConfigFrom(await loadConfig(source)));
  const listing = await sourcePackFiles(source);
  if (listing === null) return roots;
  const held = new Set([...listing.dirs, ...listing.files.map(file => file.relPath)]);
  return { ...roots, packCopy: { holds: path => held.has(relative(source, path)) } };
}

/** `files` as a run's copy of the pack folder shows them: what it does not hold is absent. */
export function packCopyView(files: WorkflowFiles, copy: PackCopy): WorkflowFiles {
  const held = (path: string): string => {
    if (copy.holds(path)) return path;
    throw Object.assign(new Error(`ENOENT: not in a run's copy of the pack, '${path}'`), {
      code: 'ENOENT',
    });
  };
  return {
    readdir: async path =>
      (await files.readdir(held(path))).filter(entry => copy.holds(join(path, entry))),
    isDirectory: async path => files.isDirectory(held(path)),
    readFile: async path => files.readFile(held(path)),
    access: async path => files.access(held(path)),
  };
}

/** The folder's tracked files and the untracked ones git does not ignore, relative to it. */
async function gitPackFiles(dir: string): Promise<string[]> {
  const result = await runGit(dir, [
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard',
  ]);
  if (result.code !== 0) {
    throw new Error(`Cannot list the pack folder ${dir} with git (exit ${String(result.code)})`);
  }
  return [...new Set(result.stdout.toString('utf8').split('\0').filter(Boolean))];
}

/**
 * A listing of `relPaths` under `dir`. A path gone since git listed it (a tracked file
 * deleted in the checkout) is skipped; a directory (a submodule) is listed whole.
 */
async function listingOf(
  dir: string,
  relPaths: readonly string[],
  skip: ReadonlySet<string>
): Promise<TreeListing> {
  const files: TreeFile[] = [];
  for (const relPath of relPaths) {
    if (!isSkipped(dir, relPath, skip)) files.push(...(await filesAt(dir, relPath, skip)));
  }
  const dirs = new Set<string>(['']);
  for (const { relPath } of files) {
    for (let parent = dirname(relPath); parent !== '.'; parent = dirname(parent)) dirs.add(parent);
  }
  return { dirs: [...dirs], files };
}

/** The files at one listed path: none when it is gone, every file under a directory. */
/** Whether `relPath`, or a folder above it, is a path the capture leaves out. */
function isSkipped(dir: string, relPath: string, skip: ReadonlySet<string>): boolean {
  for (let path = join(dir, relPath); path !== dir; path = dirname(path)) {
    if (skip.has(path)) return true;
    if (dirname(path) === path) break;
  }
  return false;
}

async function filesAt(
  dir: string,
  relPath: string,
  skip: ReadonlySet<string>
): Promise<TreeFile[]> {
  const absPath = join(dir, relPath);
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(absPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  if (info.isFile()) return [{ relPath, absPath, size: info.size, mtimeMs: info.mtimeMs }];
  if (!info.isDirectory()) return [];
  const nested = await listTree(absPath, skip);
  return nested.files.map(file => ({ ...file, relPath: join(relPath, file.relPath) }));
}

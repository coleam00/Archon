/**
 * The packaged-workflow layout, `<root>/<pack>/[<group>/]<workflow>/<file>.yaml`: which
 * packs a workflows root holds, which folders of a pack are workflow folders, and what
 * each holds (a workflow, no YAML, or a load error). A pack may declare group folders
 * (`groups:` in `.pack/pack.yaml`) that hold workflow folders one level down, so it can
 * keep `flows/<workflow>/` apart from `steps/<workflow>/`. A pack declares them because its
 * root also holds whatever else its repository carries (tests, docs), which a project's
 * dedicated workflows folder does not; only declared folders are read deeper. A YAML file
 * directly in a pack's folder is no workflow of the pack (`loosePackFiles`). Discovery,
 * script discovery, the pack lookup, capture and the bundle inventory read the tree
 * through this module so they cannot disagree about it.
 * Nothing here validates a workflow: each reader reads and parses the located file on its own
 * terms. Only `loosePackFiles` looks into a file, to tell a workflow from other YAML.
 */
import { dirname, join, parse } from 'path';
import { isRecord } from '@archon/paths/record';
import { PLUGIN_MANIFEST_FILE } from '@archon/plugin-manifest';
import { parseYaml } from '../loader/yaml';
import type { WorkflowLoadError } from '../schemas';
import {
  isValidWorkflowFolder,
  isValidWorkflowFolderSegment,
  PACK_DECLARATION_PATH,
} from '../packaged-workflow';
import { FIXTURES_DIR } from '../fixture-layout';
import { loadPackDeclaration, PackSettingsError } from '../pack-settings';
import type { WorkflowFiles } from './files';
import { getLog } from './log';

export function isYamlFile(entry: string): boolean {
  return entry.endsWith('.yaml') || entry.endsWith('.yml');
}

/** A filesystem failure as a load error: `<operation> error: <message> (<code>)`. */
export function fileSystemError(
  filename: string,
  operation: 'Directory read' | 'File read' | 'Path read',
  error: unknown
): WorkflowLoadError {
  const err = error as NodeJS.ErrnoException;
  return {
    filename,
    error: `${operation} error: ${err.message} (${err.code ?? 'unknown'})`,
    errorType: 'read_error',
    cause: error,
  };
}

/** A load error as a thrown `Error`, for a reader that fails instead of listing it. */
export function loadErrorToError({ error, cause }: WorkflowLoadError): Error {
  return new Error(error, { cause });
}

/** A failed `stat` of a packaged path: a vanished path is skipped, anything else reported. */
export function pathReadError(
  filename: string,
  logContext: Record<string, string>,
  error: unknown
): WorkflowLoadError | undefined {
  const err = error as NodeJS.ErrnoException;
  if (err.code === 'ENOENT') return undefined;
  getLog().warn({ err, ...logContext }, 'packaged_workflow_path_read_error');
  return fileSystemError(filename, 'Path read', error);
}

/** One pack directory of a scope's workflows root. */
export interface ScopePack {
  readonly name: string;
  readonly path: string;
}

/** A workflow folder holding exactly one YAML file: the packaged workflow. */
export interface PackWorkflowLocation {
  readonly kind: 'workflow';
  /**
   * The workflow folder relative to the pack, with `/`: `<workflow>`, or
   * `<group>/<workflow>` for a grouped one. It is the folder part of the workflow's owner.
   */
  readonly folder: string;
  /** The workflow folder's directory. */
  readonly path: string;
  /** Its one YAML file. */
  readonly filename: string;
}

/** What one workflow folder of a pack holds; `folder` is pack-relative, as on a location. */
export type PackWorkflowFolder =
  | PackWorkflowLocation
  /**
   * No YAML (tests, docs, assets, or a declared group holding no workflow folder): no
   * workflow. Discovery skips it; the bundle inventory rejects it.
   */
  | { readonly kind: 'empty'; readonly folder: string }
  | { readonly kind: 'error'; readonly folder: string; readonly error: WorkflowLoadError };

export type PackListing =
  | {
      readonly folders: PackWorkflowFolder[];
      /** The groups the pack declares; an error entry whose folder is one is that group's. */
      readonly groups: readonly string[];
    }
  | { readonly error: WorkflowLoadError };

/** The packs of a workflows root. A missing root holds none. */
export async function readScopePacks(
  files: WorkflowFiles,
  workflowsRoot: string
): Promise<{ packs: ScopePack[]; errors: WorkflowLoadError[] }> {
  const packs: ScopePack[] = [];
  const errors: WorkflowLoadError[] = [];
  let entries: string[];
  try {
    entries = await files.readdir(workflowsRoot);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') return { packs, errors };
    getLog().warn({ err, workflowsRoot }, 'packaged_workflow_directory_read_error');
    return { packs, errors: [fileSystemError(workflowsRoot, 'Directory read', error)] };
  }

  for (const name of entries) {
    const path = join(workflowsRoot, name);
    const read = await readScopePack(files, name, path);
    if (read === 'pack') packs.push({ name, path });
    else if (read !== undefined) errors.push(read);
  }
  return { packs, errors };
}

/**
 * Whether an entry of a workflows root is project data, never a pack. `defaults` is the
 * flat-defaults convention: loadWorkflowsFromDir reads its files. Captures taken by builds
 * that still bundled flat defaults hold `defaults/legacy/`, which packaged scanning would
 * misread and fail with "must contain exactly one .yaml" on every discovery pass.
 * `fixtures` holds dry-run stub data. Every reader that maps a workflows root to its packs
 * asks this, so a pack-folder source and script discovery agree with discovery.
 */
export function isReservedScopeDirName(name: string): boolean {
  return name === 'defaults' || name === FIXTURES_DIR;
}

/**
 * Whether a directory holds a pack manifest. Such a pack is read only by the pack loader, so
 * a copied pack loads the same tree the same way as when it was installed.
 */
export async function isPackDirectory(files: WorkflowFiles, dirPath: string): Promise<boolean> {
  try {
    await files.access(join(dirPath, PLUGIN_MANIFEST_FILE));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** A YAML file directly in a pack's folder, and where it belongs. */
export interface LoosePackFile {
  readonly message: string;
  readonly hint: string;
  /** Set when discovery does not load the file: the name a lookup of the workflow would use. */
  readonly unloadedName?: string;
}

/**
 * The workflow files lying directly in the folder of the pack `name`. In a folder with a
 * manifest, discovery loads none of them. Such a folder may be a whole repository, so only YAML
 * with the shape of a workflow counts. In a folder without one, discovery loads each YAML file
 * as a workflow of no pack. That folder is asked only when it has a `.pack/pack.yaml`, valid or
 * not: without it, it may just group workflows. `name` may be what an operator typed, so one
 * that cannot be a pack's is never read as a path.
 */
export async function loosePackFiles(
  files: WorkflowFiles,
  packPath: string,
  name: string
): Promise<LoosePackFile[]> {
  if (isReservedScopeDirName(name) || !isValidWorkflowFolderSegment(name)) return [];
  let hasManifest: boolean;
  let entries: string[];
  try {
    hasManifest = await isPackDirectory(files, packPath);
    if (!hasManifest) await files.access(join(packPath, PACK_DECLARATION_PATH));
    entries = await files.readdir(packPath);
  } catch {
    // Neither a manifest nor a declaration, or a folder discovery cannot read either and
    // reports as a load error.
    return [];
  }
  const loose: LoosePackFile[] = [];
  for (const entry of entries.filter(isYamlFile)) {
    const path = join(packPath, entry);
    // An entry that cannot be read, such as a broken link, is no workflow folder: a file.
    if (await files.isDirectory(path).catch(() => false)) continue;
    const stem = parse(entry).name;
    const lies = `${path} lies directly in the folder of pack '${name}'`;
    const hint = `It belongs in a folder of its own: ${join(packPath, stem, entry)}`;
    if (!hasManifest) {
      loose.push({
        message: `${lies}, so it is not a workflow of the pack and ${PACK_DECLARATION_PATH} does not apply to it.`,
        hint,
      });
      continue;
    }
    const workflow = await readWorkflowShape(files, path);
    if (workflow === undefined) continue;
    loose.push({
      message: `${lies}, which has an ${PLUGIN_MANIFEST_FILE}, so it is not loaded.`,
      hint,
      unloadedName: workflow.name ?? stem,
    });
  }
  return loose;
}

/**
 * The declared name of the workflow `path` looks like, or undefined when it does not look like
 * one: a mapping whose `nodes` list has an entry with an `id`. A `nodes` list alone is not
 * enough, since a kind cluster config has one too. A workflow with a mistake in it still counts.
 */
async function readWorkflowShape(
  files: WorkflowFiles,
  path: string
): Promise<{ name?: string } | undefined> {
  let document: unknown;
  try {
    document = parseYaml(await files.readFile(path));
  } catch {
    // A file that does not read or parse cannot be told to be a workflow, so it is not reported.
    return undefined;
  }
  if (!isRecord(document) || !Array.isArray(document.nodes)) return undefined;
  if (!document.nodes.some(node => isRecord(node) && 'id' in node)) return undefined;
  const { name } = document;
  return typeof name === 'string' && name !== '' ? { name } : {};
}

async function readScopePack(
  files: WorkflowFiles,
  name: string,
  packPath: string
): Promise<'pack' | WorkflowLoadError | undefined> {
  try {
    if (!(await files.isDirectory(packPath))) return undefined;
  } catch (error) {
    return pathReadError(name, { packPath }, error);
  }
  if (isReservedScopeDirName(name)) return undefined;
  if (!isValidWorkflowFolderSegment(name)) {
    return {
      filename: name,
      error: `Invalid packaged workflow pack directory '${name}'.`,
      errorType: 'validation_error',
    };
  }
  return 'pack';
}

/**
 * The workflow folders of one pack directory, in sorted order; `label` names the pack in
 * errors. Each group the pack declares (`groups:` in `.pack/pack.yaml`) lists its own
 * workflow folders in its place, or is one `empty` folder when it holds none. A folder the
 * pack does not declare as a group is read as it always was, so a root-layout pack's
 * `tests/cases/x.yaml` stays data.
 *
 * Without a readable declaration the groups are unknown, so only the pack root is listed.
 * Each workflow found there fails on the declaration when it loads, under its own file, as
 * it always has; when none is found, the listing carries the declaration's error itself,
 * so a pack whose workflows are all grouped still reports it.
 */
export async function readPackWorkflowFolders(
  files: WorkflowFiles,
  packPath: string,
  label: string
): Promise<PackListing> {
  let groups: readonly string[] = [];
  let declarationError: WorkflowLoadError | undefined;
  try {
    groups = (await loadPackDeclaration(packPath, label)).groups ?? [];
  } catch (error) {
    if (!(error instanceof PackSettingsError)) throw error;
    declarationError = {
      filename: `${label}/${PACK_DECLARATION_PATH}`,
      error: error.message,
      errorType: 'validation_error',
      cause: error,
    };
  }
  const listed = await readFolders(files, packPath, label, '', groups);
  if ('error' in listed) return listed;
  if (declarationError !== undefined && !listed.some(entry => entry.kind === 'workflow')) {
    listed.push({ kind: 'error', folder: dirname(PACK_DECLARATION_PATH), error: declarationError });
  }
  return { folders: listed, groups };
}

/**
 * The folders of `dir`, which is `prefix` within the pack, with each of `groups` read as a
 * group whether or not it exists, so a declared group that is missing is reported.
 */
async function readFolders(
  files: WorkflowFiles,
  dir: string,
  label: string,
  prefix: string,
  groups: readonly string[]
): Promise<PackWorkflowFolder[] | { error: WorkflowLoadError }> {
  let entries: string[];
  try {
    entries = await files.readdir(dir);
  } catch (error) {
    return { error: fileSystemError(`${label}${prefix && `/${prefix}`}`, 'Directory read', error) };
  }
  const folders: PackWorkflowFolder[] = [];
  for (const name of [...new Set([...entries, ...groups])].sort((a, b) => a.localeCompare(b))) {
    // A dot directory (`.shared`, `.github`, ...) is never a workflow folder: a workflow
    // folder name cannot start with a dot. A pack installed from a repository root
    // carries that repository's other directories, so these are expected, not errors.
    if (name.startsWith('.') || name === FIXTURES_DIR) continue;
    const folder = prefix ? `${prefix}/${name}` : name;
    if (groups.includes(name)) {
      folders.push(...(await readGroup(files, join(dir, name), label, folder)));
      continue;
    }
    const read = await readPackWorkflowFolder(files, join(dir, name), `${label}/${folder}`, folder);
    if (read !== undefined) folders.push(read);
  }
  return folders;
}

/** A declared group: a folder of workflow folders, holding no YAML of its own. */
async function readGroup(
  files: WorkflowFiles,
  path: string,
  label: string,
  folder: string
): Promise<PackWorkflowFolder[]> {
  const folderLabel = `${label}/${folder}`;
  const read = await readPackWorkflowFolder(files, path, folderLabel, folder);
  if (read?.kind === 'error') return [read];
  if (read?.kind !== 'empty') {
    const problem =
      read === undefined
        ? 'is not a folder of the pack'
        : 'holds YAML of its own; a group holds only workflow folders';
    const error: WorkflowLoadError = {
      filename: folderLabel,
      error: `Group '${folderLabel}' declared in ${PACK_DECLARATION_PATH} ${problem}.`,
      errorType: 'validation_error',
    };
    return [{ kind: 'error', folder, error }];
  }
  const children = await readFolders(files, path, label, folder, []);
  if ('error' in children) return [{ kind: 'error', folder, error: children.error }];
  return children.some(entry => entry.kind !== 'empty') ? children : [read];
}

async function readPackWorkflowFolder(
  files: WorkflowFiles,
  path: string,
  folderLabel: string,
  folder: string
): Promise<PackWorkflowFolder | undefined> {
  try {
    if (!(await files.isDirectory(path))) return undefined;
  } catch (error) {
    const pathError = pathReadError(folderLabel, { workflowPath: path }, error);
    return pathError && { kind: 'error', folder, error: pathError };
  }
  if (!isValidWorkflowFolder(folder)) {
    const error: WorkflowLoadError = {
      filename: folderLabel,
      error: `Invalid packaged workflow directory '${folderLabel}'.`,
      errorType: 'validation_error',
    };
    return { kind: 'error', folder, error };
  }
  const yamlFiles = await listYamlFiles(files, path, folderLabel);
  if (!Array.isArray(yamlFiles)) return { kind: 'error', folder, error: yamlFiles };
  if (yamlFiles.length === 0) return { kind: 'empty', folder };
  if (yamlFiles.length !== 1) {
    return { kind: 'error', folder, error: yamlCountError(folderLabel, yamlFiles.length) };
  }
  return { kind: 'workflow', folder, path, filename: yamlFiles[0] };
}

/** A packaged workflow folder must hold exactly one YAML file; `found` is how many it holds. */
export function yamlCountError(folderLabel: string, found: number): WorkflowLoadError {
  return {
    filename: folderLabel,
    error: `Packaged workflow '${folderLabel}' must contain exactly one .yaml or .yml file (found ${found}).`,
    errorType: 'validation_error',
  };
}

async function listYamlFiles(
  files: WorkflowFiles,
  dir: string,
  label: string
): Promise<string[] | WorkflowLoadError> {
  try {
    return (await files.readdir(dir)).filter(isYamlFile);
  } catch (error) {
    return fileSystemError(label, 'Directory read', error);
  }
}

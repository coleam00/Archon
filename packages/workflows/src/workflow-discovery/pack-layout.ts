/**
 * The packaged-workflow layout, `<root>/<pack>/[<group>/]<workflow>/<file>.yaml`: which
 * packs a workflows root holds, which folders of a pack are workflow folders, and what
 * each holds (a workflow, no YAML, or a load error). A pack may declare group folders
 * (`groups:` in `.pack/pack.yaml`) that hold workflow folders one level down, so it can
 * keep `flows/<workflow>/` apart from `steps/<workflow>/`. A pack declares them because its
 * root also holds whatever else its repository carries (tests, docs), which a project's
 * dedicated workflows folder does not; only declared folders are read deeper. Discovery,
 * script discovery, the pack lookup, capture and the bundle inventory read the tree
 * through this module so they cannot disagree about it.
 * Nothing here parses a workflow: each reader reads and parses the located file on its own
 * terms.
 */
import { readdir, stat } from 'fs/promises';
import { dirname, join } from 'path';
import type { WorkflowLoadError } from '../schemas';
import {
  isValidWorkflowFolder,
  isValidWorkflowFolderSegment,
  PACK_DECLARATION_PATH,
} from '../packaged-workflow';
import { FIXTURES_DIR } from '../fixture-layout';
import { loadPackDeclaration, PackSettingsError } from '../pack-settings';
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

function sorted(entries: string[]): string[] {
  return entries.sort((a, b) => a.localeCompare(b));
}

/** The packs of a workflows root. A missing root holds none. */
export async function readScopePacks(
  workflowsRoot: string
): Promise<{ packs: ScopePack[]; errors: WorkflowLoadError[] }> {
  const packs: ScopePack[] = [];
  const errors: WorkflowLoadError[] = [];
  let entries: string[];
  try {
    entries = await readdir(workflowsRoot);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') return { packs, errors };
    getLog().warn({ err, workflowsRoot }, 'packaged_workflow_directory_read_error');
    return { packs, errors: [fileSystemError(workflowsRoot, 'Directory read', error)] };
  }

  for (const name of sorted(entries)) {
    const path = join(workflowsRoot, name);
    const read = await readScopePack(name, path);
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

async function readScopePack(
  name: string,
  packPath: string
): Promise<'pack' | WorkflowLoadError | undefined> {
  try {
    if (!(await stat(packPath)).isDirectory()) return undefined;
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
  const listed = await readFolders(packPath, label, '', groups);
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
  dir: string,
  label: string,
  prefix: string,
  groups: readonly string[]
): Promise<PackWorkflowFolder[] | { error: WorkflowLoadError }> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    return { error: fileSystemError(`${label}${prefix && `/${prefix}`}`, 'Directory read', error) };
  }
  const folders: PackWorkflowFolder[] = [];
  for (const name of sorted([...new Set([...entries, ...groups])])) {
    // A dot directory (`.shared`, `.github`, ...) is never a workflow folder: a workflow
    // folder name cannot start with a dot. A pack installed from a repository root
    // carries that repository's other directories, so these are expected, not errors.
    if (name.startsWith('.') || name === FIXTURES_DIR) continue;
    const folder = prefix ? `${prefix}/${name}` : name;
    if (groups.includes(name)) {
      folders.push(...(await readGroup(join(dir, name), label, folder)));
      continue;
    }
    const read = await readPackWorkflowFolder(join(dir, name), `${label}/${folder}`, folder);
    if (read !== undefined) folders.push(read);
  }
  return folders;
}

/** A declared group: a folder of workflow folders, holding no YAML of its own. */
async function readGroup(
  path: string,
  label: string,
  folder: string
): Promise<PackWorkflowFolder[]> {
  const folderLabel = `${label}/${folder}`;
  const read = await readPackWorkflowFolder(path, folderLabel, folder);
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
  const children = await readFolders(path, label, folder, []);
  if ('error' in children) return [{ kind: 'error', folder, error: children.error }];
  return children.some(entry => entry.kind !== 'empty') ? children : [read];
}

async function readPackWorkflowFolder(
  path: string,
  folderLabel: string,
  folder: string
): Promise<PackWorkflowFolder | undefined> {
  try {
    if (!(await stat(path)).isDirectory()) return undefined;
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
  const yamlFiles = await listYamlFiles(path, folderLabel);
  if (!Array.isArray(yamlFiles)) return { kind: 'error', folder, error: yamlFiles };
  if (yamlFiles.length === 0) return { kind: 'empty', folder };
  if (yamlFiles.length !== 1) {
    return { kind: 'error', folder, error: yamlCountError(folderLabel, yamlFiles.length) };
  }
  return { kind: 'workflow', folder, path, filename: yamlFiles[0] };
}

/**
 * The pack root of a packaged workflow file discovery read at `path`, whose
 * `relativePath` is `<pack>/<folder>/<file>`: the folder may be grouped, so the pack is
 * as many folders up as `relativePath` has below the pack.
 */
export function packRootOfWorkflowFile(path: string, relativePath: string): string {
  let root = path;
  for (let below = relativePath.split('/').length - 1; below > 0; below--) root = dirname(root);
  return root;
}

/** A packaged workflow folder must hold exactly one YAML file; `found` is how many it holds. */
export function yamlCountError(folderLabel: string, found: number): WorkflowLoadError {
  return {
    filename: folderLabel,
    error: `Packaged workflow '${folderLabel}' must contain exactly one .yaml or .yml file (found ${found}).`,
    errorType: 'validation_error',
  };
}

async function listYamlFiles(dir: string, label: string): Promise<string[] | WorkflowLoadError> {
  try {
    return sorted((await readdir(dir)).filter(isYamlFile));
  } catch (error) {
    return fileSystemError(label, 'Directory read', error);
  }
}

/**
 * The packaged-workflow layout, `<root>/<pack>/[<group>/]<workflow>/<file>.yaml`: which
 * packs a workflows root holds, which folders of a pack are workflow folders, and what
 * each holds (a workflow, no YAML, or a load error). A pack folder with no direct YAML is
 * a group, read one level deep (`MAX_DISCOVERY_DEPTH`, the grouping rule projects use), so
 * a pack can keep `flows/<workflow>/` apart from `steps/<workflow>/`. In a group, a folder
 * is a workflow folder only when it holds a YAML file named after it (`steps/a/a.yaml`):
 * a pack's `tests/cases/x.yaml` or `docs/examples/x.yaml` stays data, as it was before
 * packs could group. Discovery, script
 * discovery, the pack lookup, capture and the bundle inventory read the tree through this
 * module so they cannot disagree about it.
 * Nothing here parses: each reader reads and parses the located file on its own terms.
 */
import { readdir, stat } from 'fs/promises';
import { dirname, join } from 'path';
import type { WorkflowLoadError } from '../schemas';
import { MAX_DISCOVERY_DEPTH } from '../command-validation';
import { isValidWorkflowFolder, isValidWorkflowFolderSegment } from '../packaged-workflow';
import { FIXTURES_DIR } from '../fixture-layout';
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
   * No YAML at the root or one group deep (tests, docs, assets): no workflow. Discovery
   * skips it; the bundle inventory rejects it.
   */
  | { readonly kind: 'empty'; readonly folder: string }
  | { readonly kind: 'error'; readonly folder: string; readonly error: WorkflowLoadError };

export type PackListing =
  | { readonly folders: PackWorkflowFolder[] }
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
 * errors. A folder with no direct YAML is a group: its own folders are listed in its
 * place, and a group with no workflow or error below it is listed as one `empty` folder.
 * A group's folder without a YAML file named after it is `empty`, whatever else it holds.
 */
export async function readPackWorkflowFolders(
  packPath: string,
  label: string
): Promise<PackListing> {
  const listed = await readFolderLevel(packPath, label, '', 0);
  return 'error' in listed ? listed : { folders: listed };
}

/** The folders of `dir`, which is `prefix` within the pack and `depth` groups deep. */
async function readFolderLevel(
  dir: string,
  label: string,
  prefix: string,
  depth: number
): Promise<PackWorkflowFolder[] | { error: WorkflowLoadError }> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    return { error: fileSystemError(`${label}${prefix && `/${prefix}`}`, 'Directory read', error) };
  }
  const folders: PackWorkflowFolder[] = [];
  for (const name of sorted(entries)) {
    // A dot directory (`.shared`, `.github`, ...) is never a workflow folder: a workflow
    // folder name cannot start with a dot. A pack installed from a repository root
    // carries that repository's other directories, so these are expected, not errors.
    if (name.startsWith('.') || name === FIXTURES_DIR) continue;
    const folder = prefix ? `${prefix}/${name}` : name;
    const read = await readPackWorkflowFolder(
      join(dir, name),
      `${label}/${folder}`,
      folder,
      depth > 0 ? name : undefined
    );
    if (read?.kind !== 'empty' || depth >= MAX_DISCOVERY_DEPTH) {
      if (read !== undefined) folders.push(read);
      continue;
    }
    const grouped = await readFolderLevel(join(dir, name), label, folder, depth + 1);
    if ('error' in grouped) folders.push({ kind: 'error', folder, error: grouped.error });
    // A folder with neither a workflow nor an error below it is one empty folder, as before.
    else folders.push(...(grouped.some(entry => entry.kind !== 'empty') ? grouped : [read]));
  }
  return folders;
}

/** @param namedAfter in a group, the name a workflow folder's YAML file must have. */
async function readPackWorkflowFolder(
  path: string,
  folderLabel: string,
  folder: string,
  namedAfter?: string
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
  const isWorkflowFolder =
    namedAfter === undefined
      ? yamlFiles.length > 0
      : yamlFiles.some(file => file === `${namedAfter}.yaml` || file === `${namedAfter}.yml`);
  if (!isWorkflowFolder) return { kind: 'empty', folder };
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

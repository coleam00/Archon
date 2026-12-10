import { type ProviderRegistry } from '@archon/provider-contract';
import { readFile, readdir, access, stat } from 'fs/promises';
import { join, resolve } from 'path';
import { PLUGIN_MANIFEST_FILE } from '@archon/plugin-manifest';
import type {
  WorkflowDefinition,
  WorkflowLoadError,
  WorkflowOrigin,
  WorkflowSource,
} from '../schemas';
import { isIncludeDirective } from '../schemas';
import { visitNodeTemplateSlots } from '../template-walker';
import { PACK_DIR_REFERENCE } from '../workflow-variables';
import type { PublishedPackIdentity } from '../schemas/pack-settings';
import { PackSettingsError } from '../pack-settings';
import { loadPackParseContext, type PackParseContext } from '../pack-schemas';
import { packFilesAt } from '../pack-file-source';
import type { WorkflowSourceRoots } from '../workflow-source/roots';
import { MAX_DISCOVERY_DEPTH } from '../command-validation';
import { parseWorkflow, type ParseResult } from '../loader';
import { qualifyWorkflowResources, type WorkflowResourceOwner } from '../packaged-workflow';
import { FIXTURES_DIR } from '../fixture-layout';
import { getLog } from './log';
import {
  fileSystemError,
  isYamlFile,
  readPackWorkflowFolders,
  readScopePacks,
  type PackWorkflowLocation,
} from './pack-layout';

/** What parsing a workflow file needs beyond its content. */
export interface WorkflowParseContext {
  providers: ProviderRegistry;
  /** Env names the exec env-read checker treats as supplied. */
  configuredEnvNames: ReadonlySet<string>;
  /**
   * The roots discovery reads, when it has them. A pack inside a run's capture reads the
   * capture's record of the pack files it could not freeze (`packFilesAt`).
   */
  roots?: WorkflowSourceRoots;
}

/**
 * One parsed workflow file: its definition plus the non-fatal warnings raised
 * parsing it (unknown keys — #2213).
 *
 * The warnings live ON the entry rather than in a map beside it deliberately.
 * Overrides here are last-writer-wins by bare filename, and a filename can
 * legitimately appear twice (root and a 1-level subfolder). With two parallel
 * maps the winner's definition and the loser's warnings could survive together,
 * telling an author a clean workflow declares a key it does not contain. One
 * value means a single `Map.set()` replaces both halves atomically, so they
 * cannot disagree.
 */
export interface ParsedWorkflowFile {
  /** Where the text was read; carried out of discovery on `WorkflowWithSource.origin`. */
  origin: WorkflowOrigin;
  workflow: WorkflowDefinition;
  /** The file's own definition, before pack qualification and include expansion. */
  definition: WorkflowDefinition;
  /** Empty for a clean file. */
  parseWarnings: readonly string[];
}

/**
 * One parsed workflow file. `definition` is kept before `owner` qualifies the workflow's
 * commands and scripts in place, so a by-name read serves the file as written without
 * parsing it again by a second copy of discovery's rules.
 */
export function parsedWorkflowFile(
  workflow: WorkflowDefinition,
  parseWarnings: readonly string[],
  origin: WorkflowOrigin,
  owner?: WorkflowResourceOwner
): ParsedWorkflowFile {
  const definition = structuredClone(workflow);
  if (owner !== undefined) qualifyWorkflowResources(workflow, owner);
  return { workflow, definition, parseWarnings, origin };
}

/** A discovered workflow file with the scope it came from. */
export type ScopeFile = ParsedWorkflowFile & { source: WorkflowSource };

export interface DirLoadResult {
  workflows: Map<string, ParsedWorkflowFile>;
  errors: WorkflowLoadError[];
}

/** One workflow loaded from a pack's `<workflow>/` folder. */
export interface PackWorkflowFile {
  folder: string;
  filename: string;
  parsed: ParsedWorkflowFile;
}

/**
 * One pack directory to load: `pack` qualifies its resources and keys its settings,
 * `label` names it in errors.
 */
export interface PackLoad extends WorkflowParseContext {
  pack: string;
  source: WorkflowSource;
  label: string;
  /** The pack's `<owner>/<name>` when it is known (`WorkflowPack.published`). */
  published?: PublishedPackIdentity;
}

export function mergeScopeResults(base: DirLoadResult, packaged: DirLoadResult): DirLoadResult {
  for (const [filename, parsed] of packaged.workflows) {
    const flat = base.workflows.get(filename);
    if (flat === undefined) {
      base.workflows.set(filename, parsed);
      continue;
    }

    base.workflows.delete(filename);
    // One error per dropped workflow, under its declared name, so a lookup by either
    // name finds why it did not load.
    const error = `Workflow filename collision within one scope: '${filename}'. Workflow filenames must be unique across flat and packaged folders.`;
    for (const dropped of [flat, parsed]) {
      base.errors.push(collisionError(filename, dropped, error));
    }
  }
  base.errors.push(...packaged.errors);
  return base;
}

function collisionError(
  filename: string,
  dropped: ParsedWorkflowFile,
  error: string
): WorkflowLoadError {
  return { filename, workflowName: dropped.workflow.name, error, errorType: 'validation_error' };
}

/** A scope directory's flat workflows and its packaged workflows, merged. */
export async function loadScopeDirectory(
  context: WorkflowParseContext,
  flatDir: string,
  packagedRoot: string,
  source: WorkflowSource
): Promise<DirLoadResult> {
  return mergeScopeResults(
    await loadWorkflowsFromDir(context, flatDir),
    await loadPackagedWorkflowsFromDir(context, packagedRoot, source)
  );
}

// `MAX_DISCOVERY_DEPTH` (= 1: one level of grouping, e.g.
// `.archon/workflows/team/foo.yaml`) is imported from `command-validation`,
// the dependency-free leaf module, so the loader here and the workflow-name
// validator there share one source of truth and cannot drift apart. We stop at
// one level deliberately — deeper nesting has never been part of the documented
// convention and adds only routing ambiguity.

async function isPackDirectory(dirPath: string): Promise<boolean> {
  try {
    await access(join(dirPath, PLUGIN_MANIFEST_FILE));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function isWorkflowSubdirectory(
  entryPath: string,
  entry: string,
  depth: number
): Promise<boolean> {
  // A `fixtures/` directory holds fixture data, never workflows, at any depth.
  if (entry === FIXTURES_DIR) return false;
  // Only descend if we're still within the depth cap. Past the cap,
  // subdirectories are ignored (same convention as the paths-package
  // `findCommandFiles` depth cap).
  if (depth >= MAX_DISCOVERY_DEPTH) return false;
  // A directory holding a pack manifest is a pack, read only by the pack loader,
  // so a copied pack loads the same tree the same way as when it was installed.
  return !(await isPackDirectory(entryPath));
}

/**
 * Load workflows from a directory, descending at most `MAX_DISCOVERY_DEPTH`
 * folders deep. Files deeper than the cap are silently skipped.
 * Failures are per-file: one broken file does not abort loading the rest.
 */
export async function loadWorkflowsFromDir(
  context: WorkflowParseContext,
  dirPath: string,
  depth = 0,
  /** `dirPath` under the scope's workflows folder: `''` at the top, `<group>/` below. */
  relativeDir = ''
): Promise<DirLoadResult> {
  const result: DirLoadResult = { workflows: new Map(), errors: [] };
  let entries: string[];
  try {
    entries = await readdir(dirPath);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      getLog().debug({ dirPath }, 'workflow_directory_not_found');
    } else {
      getLog().warn({ err, dirPath }, 'workflow_directory_read_error');
      result.errors.push(fileSystemError(dirPath, 'Directory read', error));
    }
    return result;
  }

  for (const entry of entries) {
    const entryPath = join(dirPath, entry);
    try {
      await loadDirEntry(context, result, dirPath, entry, depth, relativeDir);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      getLog().warn({ err, entryPath }, 'workflow_file_read_error');
      result.errors.push(fileSystemError(entry, 'File read', error));
    }
  }
  return result;
}

async function loadDirEntry(
  context: WorkflowParseContext,
  into: DirLoadResult,
  dirPath: string,
  entry: string,
  depth: number,
  relativeDir: string
): Promise<void> {
  const entryPath = join(dirPath, entry);
  if ((await stat(entryPath)).isDirectory()) {
    if (!(await isWorkflowSubdirectory(entryPath, entry, depth))) return;
    const subResult = await loadWorkflowsFromDir(
      context,
      entryPath,
      depth + 1,
      `${relativeDir}${entry}/`
    );
    for (const [filename, parsed] of subResult.workflows) {
      into.workflows.set(filename, parsed);
    }
    into.errors.push(...subResult.errors);
    return;
  }
  if (!isYamlFile(entry)) return;

  const content = await readFile(entryPath, 'utf-8');
  const result = parseWorkflow(content, entry, context.providers, context.configuredEnvNames);
  if (!result.workflow) {
    into.errors.push(result.error);
    return;
  }
  const packDirReader = findPackDirReference(result.workflow.nodes);
  if (packDirReader !== undefined) {
    into.errors.push({
      filename: entry,
      workflowName: result.workflow.name,
      error: `Node '${packDirReader}' references $PACK_DIR, but this workflow is not in a pack. $PACK_DIR names the pack folder of a packaged workflow (.archon/workflows/<pack>/[<group>/]<workflow>/<workflow>.yaml); move the workflow into one.`,
      errorType: 'validation_error',
    });
    return;
  }
  into.workflows.set(
    entry,
    parsedWorkflowFile(result.workflow, result.warnings, {
      kind: 'file',
      path: resolve(entryPath),
      relativePath: `${relativeDir}${entry}`,
    })
  );
  getLog().debug({ workflowName: result.workflow.name, dirPath }, 'workflow_loaded');
}

/**
 * Load every `<workflow>/<one>.yaml` of one pack directory, qualifying each workflow's
 * commands and scripts to its own folder and attaching the pack it came from.
 *
 * The pack's settings declaration is read once. An invalid one fails every workflow of
 * the pack, each under its own file: a workflow whose settings cannot be known must not
 * run with a guess at them.
 */
export async function loadPackWorkflows(
  pack: PackLoad,
  packPath: string
): Promise<{ files: PackWorkflowFile[]; errors: WorkflowLoadError[] }> {
  const files: PackWorkflowFile[] = [];
  const errors: WorkflowLoadError[] = [];
  const listing = await readPackWorkflowFolders(packPath, pack.label);
  if ('error' in listing) return { files, errors: [listing.error] };
  const packContext = await packWorkflowParseContext(pack, packPath);
  for (const entry of listing.folders) {
    if (entry.kind === 'empty') continue;
    if (entry.kind === 'error') {
      errors.push(entry.error);
      continue;
    }
    const loaded = await loadPackWorkflowFile(pack, packContext, entry);
    if ('parsed' in loaded) files.push(loaded);
    else errors.push(loaded);
  }
  return { files, errors };
}

interface PackWorkflowParseContext extends PackParseContext {
  readonly declarationWarnings: readonly string[];
}

async function packWorkflowParseContext(
  pack: PackLoad,
  packPath: string
): Promise<PackWorkflowParseContext | PackSettingsError> {
  try {
    const { context, warnings } = await loadPackParseContext(
      await packFilesAt(pack.roots, packPath),
      {
        key: pack.pack,
        source: pack.source,
        ...(pack.published ? { published: pack.published } : {}),
      },
      pack.label
    );
    return { ...context, declarationWarnings: warnings };
  } catch (error) {
    if (!(error instanceof PackSettingsError)) throw error;
    getLog().warn({ err: error, packPath }, 'pack_declaration_invalid');
    return error;
  }
}

function parsePackText(
  pack: PackLoad,
  packContext: PackParseContext,
  filename: string,
  content: string
): ParseResult {
  return parseWorkflow(content, filename, pack.providers, pack.configuredEnvNames, packContext);
}

/**
 * Parse `content` as the text of the workflow file `filename` of the pack at `packPath`,
 * with the pack context discovery loads that pack with. A writer checks the new text of a
 * packaged workflow by it.
 */
export async function parsePackWorkflowText(
  pack: PackLoad,
  packPath: string,
  filename: string,
  content: string
): Promise<ParseResult> {
  const packContext = await packWorkflowParseContext(pack, packPath);
  if (packContext instanceof PackSettingsError) {
    return {
      workflow: null,
      error: { filename, error: packContext.message, errorType: 'validation_error' },
    };
  }
  return parsePackText(pack, packContext, filename, content);
}

/** Load the workflow at an explicit path, where sibling workflow folders may reuse its filename. */
export async function loadPackWorkflowAt(
  pack: PackLoad,
  packPath: string,
  folder: string,
  filename: string
): Promise<PackWorkflowFile | WorkflowLoadError | undefined> {
  const listing = await readPackWorkflowFolders(packPath, pack.label);
  if ('error' in listing) return listing.error;
  const entry = listing.folders.find(entry => entry.folder === folder);
  if (entry?.kind === 'error') return entry.error;
  if (entry?.kind !== 'workflow' || entry.filename !== filename) return undefined;
  return loadPackWorkflowFile(pack, await packWorkflowParseContext(pack, packPath), entry);
}

/** The one workflow file of a pack's `<workflow>/` folder: its workflow or its load error. */
async function loadPackWorkflowFile(
  pack: PackLoad,
  packContext: PackWorkflowParseContext | PackSettingsError,
  { folder, path, filename }: PackWorkflowLocation
): Promise<PackWorkflowFile | WorkflowLoadError> {
  const folderLabel = `${pack.label}/${folder}`;
  // A scope file's error keeps its bare filename, which resume matches against a
  // run's workflow name. An installed pack's error names the pack and folder.
  const errorFilename = pack.source === 'installed' ? `${folderLabel}/${filename}` : filename;
  if (packContext instanceof PackSettingsError) {
    return { filename: errorFilename, error: packContext.message, errorType: 'validation_error' };
  }
  let content: string;
  try {
    content = await readFile(join(path, filename), 'utf-8');
  } catch (error) {
    return fileSystemError(`${folderLabel}/${filename}`, 'File read', error);
  }
  const parsed = parsePackText(pack, packContext, filename, content);
  if (!parsed.workflow) return { ...parsed.error, filename: errorFilename };
  return {
    folder,
    filename,
    parsed: parsedWorkflowFile(
      parsed.workflow,
      [...parsed.warnings, ...packContext.declarationWarnings],
      { kind: 'file', path: resolve(path, filename), relativePath: `${folderLabel}/${filename}` },
      { source: pack.source, pack: pack.pack, workflow: folder }
    ),
  };
}

export async function loadPackagedWorkflowsFromDir(
  context: WorkflowParseContext,
  workflowsRoot: string,
  source: WorkflowSource
): Promise<DirLoadResult> {
  const { packs, errors } = await readScopePacks(workflowsRoot);
  const result: DirLoadResult = { workflows: new Map(), errors };
  const collided = new Set<string>();
  for (const pack of packs) {
    await addPackToScope(context, result, collided, { ...pack, source });
  }
  return result;
}

/**
 * Load one pack into a scope's packaged result. Two workflows of the scope's packs with
 * one filename both fail: a scope keys workflows by filename, so either would silently
 * replace the other. A grouped workflow is keyed by its path in the scope
 * (`<pack>/<group>/<workflow>/<file>`), as installed discovery keys it, so file names stay
 * local to their workflow folders and its authored `name:` alone identifies it. A
 * pack-folder source is loaded through this too, so a pack folder and a pack in
 * `.archon/workflows` key and collide the same way. Returns the workflow files the pack
 * loaded, before any collision drops one.
 */
export async function addPackToScope(
  context: WorkflowParseContext,
  result: DirLoadResult,
  collided: Set<string>,
  pack: { name: string; path: string; source: WorkflowSource; published?: PublishedPackIdentity }
): Promise<readonly PackWorkflowFile[]> {
  const loaded = await loadPackWorkflows(
    {
      ...context,
      pack: pack.name,
      source: pack.source,
      label: pack.name,
      ...(pack.published ? { published: pack.published } : {}),
    },
    pack.path
  );
  result.errors.push(...loaded.errors);
  for (const { folder, filename: file, parsed } of loaded.files) {
    // A grouped folder is `<group>/<workflow>`; a flat pack's workflows keep the file name.
    const filename = folder.includes('/') ? `${pack.name}/${folder}/${file}` : file;
    const kept = result.workflows.get(filename);
    if (kept !== undefined || collided.has(filename)) {
      result.workflows.delete(filename);
      collided.add(filename);
      // One error per dropped workflow, under its declared name: the one loaded earlier
      // on its first collision, and each later one.
      const error = `Workflow filename collision across packaged folders: '${filename}'. Workflow filenames must be unique within a scope.`;
      for (const dropped of kept === undefined ? [parsed] : [kept, parsed]) {
        result.errors.push(collisionError(filename, dropped, error));
      }
      continue;
    }
    result.workflows.set(filename, parsed);
  }
  return loaded.files;
}

/**
 * The id of the first node whose YAML text references `$PACK_DIR`. Only a flat or grouped
 * workflow is checked: it has no pack, so the reference could never resolve at run time.
 */
function findPackDirReference(nodes: WorkflowDefinition['nodes']): string | undefined {
  for (const node of nodes) {
    if (isIncludeDirective(node)) continue;
    let found = false;
    visitNodeTemplateSlots(node, slot => {
      if (PACK_DIR_REFERENCE.test(slot.value)) found = true;
    });
    if (found) return node.id;
  }
  return undefined;
}

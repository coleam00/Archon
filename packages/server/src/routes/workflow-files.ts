import { readdir, readFile, stat } from 'fs/promises';
import { join, basename, resolve } from 'path';
import { getBundledWorkflowsPath, getWorkflowFolderSearchPaths } from '@archon/paths';
import { isMissingPathError } from '@archon/paths/missing-path';
import { providerRegistry } from '@archon/providers';
import {
  isPackDirectory,
  isYamlFile,
  loadErrorToError,
  readPackWorkflowFolders,
  readScopePacks,
  type PackWorkflowFolder,
  type PackWorkflowLocation,
} from '@archon/workflows/pack-layout';
import { parseWorkflow, parseYaml } from '@archon/workflows/loader';
import { BUNDLED_WORKFLOWS } from '@archon/workflows/defaults';
import {
  AmbiguousSourcePackError,
  type SourcePackFolder,
  sourcePackFolder,
} from '@archon/workflows/workflow-source';

/** A workflow definition found by name: its text, where it came from, and how it parsed. */
export interface WorkflowFile {
  filename: string;
  parsed: ReturnType<typeof parseWorkflow>;
  /** The file text as read. */
  content: string;
}

/** A workflow file found under a workflows folder on disk. */
export interface RawWorkflowFile extends WorkflowFile {
  absolutePath: string;
  /** True for `<pack>/<workflow>/<file>.yaml`; false for a flat `<name>.yaml`. */
  packaged: boolean;
}

/**
 * The name a parsed file declares, including one the parser refused after reading its name
 * (an unaddressable name, or a named schema the builder cannot resolve). Undefined when the
 * file did not parse that far; a lookup then lets the file stem stand in.
 */
function declaredName(parsed: WorkflowFile['parsed']): string | undefined {
  return parsed.workflow?.name ?? parsed.error?.workflowName;
}

export async function findFlatWorkflowAt(
  dir: string,
  name: string
): Promise<RawWorkflowFile | null> {
  const acceptedNames = new Set(name.includes('/') ? [name, basename(name)] : [name]);
  for (const ext of ['yaml', 'yml']) {
    const filename = `${name}.${ext}`;
    const absolutePath = join(dir, filename);
    try {
      const content = await readFile(absolutePath, 'utf-8');
      const parsed = parseWorkflow(content, filename, providerRegistry);
      const declared = declaredName(parsed);
      if (declared !== undefined && !acceptedNames.has(declared)) continue;
      return { absolutePath, filename, packaged: false, parsed, content };
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }
  }
  return null;
}

/**
 * The workflow as authored: the YAML mapping before the engine's normalizing
 * transform. The builder edits this shape, and the normalized `workflow` cannot
 * be sent back (validate rejects it), so GET returns both. Parsed with the same
 * parser the loader uses; undefined when the top level is not a mapping.
 */
export function authoredForm(content: string): Record<string, unknown> | undefined {
  const raw = parseYaml(content);
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined;
}

/** A by-name lookup matched a packaged workflow folder that discovery reports as a load error. */
export class PackagedWorkflowFolderError extends Error {}

/** The one YAML file of a packaged workflow folder, read and parsed; null when it vanished. */
async function readPackagedFile(
  pack: string,
  { folder, path, filename }: PackWorkflowLocation
): Promise<RawWorkflowFile | null> {
  const absolutePath = join(path, filename);
  let content: string;
  try {
    content = await readFile(absolutePath, 'utf-8');
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
  return {
    absolutePath,
    filename: `${pack}/${folder}/${filename}`,
    packaged: true,
    parsed: parseWorkflow(content, filename, providerRegistry),
    content,
  };
}

/**
 * A packaged workflow answers to the name it declares. One with no declared name has its
 * file stem or workflow folder stand in, letting GET report why the named workflow is broken.
 */
function answersToName(file: RawWorkflowFile, name: string, workflowFolder?: string): boolean {
  const declared = declaredName(file.parsed);
  if (declared !== undefined) return declared === name;
  return yamlStem(basename(file.absolutePath)) === name || workflowFolder === name;
}

export function yamlStem(filename: string): string {
  return filename.replace(/\.ya?ml$/, '');
}

interface PackagedMatches {
  files: RawWorkflowFile[];
  /** Malformed workflow folders that answer to the name by folder name or YAML stem. */
  folderErrors: PackagedWorkflowFolderError[];
}

/** The load error of a malformed folder that answers to `name`, by folder name or YAML stem. */
function folderErrorFor(
  entry: Extract<PackWorkflowFolder, { kind: 'error' }>,
  name: string
): PackagedWorkflowFolderError | undefined {
  // An unreadable folder may hold the named workflow; its YAML stems are unknown.
  if (entry.error.errorType === 'read_error') throw loadErrorToError(entry.error);
  const answers = entry.folder === name || entry.yamlFiles.some(file => yamlStem(file) === name);
  return answers ? new PackagedWorkflowFolderError(entry.error.error) : undefined;
}

async function collectPackMatches(
  pack: string,
  packPath: string,
  name: string,
  matches: PackagedMatches
): Promise<void> {
  const listing = await readPackWorkflowFolders(packPath, pack);
  if ('error' in listing) throw loadErrorToError(listing.error);
  for (const entry of listing.folders) {
    if (entry.kind === 'empty') continue;
    if (entry.kind === 'error') {
      const folderError = folderErrorFor(entry, name);
      if (folderError !== undefined) matches.folderErrors.push(folderError);
      continue;
    }
    const file = await readPackagedFile(pack, entry);
    if (file !== null && answersToName(file, name, entry.folder)) matches.files.push(file);
  }
}

/**
 * The packaged workflow `name` resolves to under `workflowsRoot`. A workflow file that
 * answers to the name wins, because discovery lists it; only when none does, a malformed
 * workflow folder that answers to the name throws its discovery load error rather than
 * reading as not found. An unreadable root, pack or workflow folder fails the lookup.
 * An invalid pack directory is skipped: no workflow name attributes to it. So is
 * `skipPack`, a pack that discovery drops.
 */
export async function findPackagedWorkflowAt(
  workflowsRoot: string,
  name: string,
  skipPack?: string
): Promise<RawWorkflowFile | null> {
  const { packs, errors } = await readScopePacks(workflowsRoot);
  const unreadable = errors.find(error => error.errorType === 'read_error');
  if (unreadable !== undefined) throw loadErrorToError(unreadable);

  const matches: PackagedMatches = { files: [], folderErrors: [] };
  for (const pack of packs) {
    if (pack.name !== skipPack) await collectPackMatches(pack.name, pack.path, name, matches);
  }
  return singleMatch(matches, name);
}

function singleMatch(matches: PackagedMatches, name: string): RawWorkflowFile | null {
  if (matches.files.length > 1) {
    throw new Error(`Multiple packaged workflows declare the name '${name}'`);
  }
  const [file] = matches.files;
  if (file !== undefined) return file;
  const [folderError] = matches.folderErrors;
  if (folderError !== undefined) throw folderError;
  return null;
}

/**
 * The project root as a pack folder. A root manifest that does not read as a pack is no
 * pack here: discovery reports it as that pack's load error, and the project's other
 * workflows still resolve. With two copies of the pack it returns that error, which
 * `findBesideTwoCopies` handles.
 */
async function projectPackFolder(
  projectRoot: string
): Promise<SourcePackFolder | AmbiguousSourcePackError | null> {
  try {
    return await sourcePackFolder(projectRoot);
  } catch (error) {
    return error instanceof AmbiguousSourcePackError ? error : null;
  }
}

/** A loose YAML file of the nested copy's folder, read; null when it is a folder or vanished. */
async function readLooseFile(absolutePath: string): Promise<string | null> {
  try {
    if ((await stat(absolutePath)).isDirectory()) return null;
    return await readFile(absolutePath, 'utf-8');
  } catch (error) {
    // A dangling link, or a file removed since the listing, cannot hold the name.
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

/**
 * A YAML file directly under the nested copy's folder that answers to `name`. Without a
 * manifest that folder is also a grouping folder, and discovery lists those files as flat
 * workflows by the names they declare; with one, it reads the folder only as a pack. A file
 * that declares no name answers by its stem only when no other file there declares `name`.
 */
async function findLooseInNestedCopy(
  workflowsRoot: string,
  pack: string,
  name: string
): Promise<RawWorkflowFile | null> {
  const folder = join(workflowsRoot, pack);
  if (await isPackDirectory(folder)) return null;
  const declaring: RawWorkflowFile[] = [];
  const unnamed: RawWorkflowFile[] = [];
  for (const entry of await readdir(folder)) {
    const absolutePath = join(folder, entry);
    if (!isYamlFile(entry)) continue;
    const content = await readLooseFile(absolutePath);
    if (content === null) continue;
    const parsed = parseWorkflow(content, entry, providerRegistry);
    const file = { absolutePath, filename: `${pack}/${entry}`, packaged: false, parsed, content };
    if (!answersToName(file, name)) continue;
    (declaredName(file.parsed) === undefined ? unnamed : declaring).push(file);
  }
  const files = declaring.length > 0 ? declaring : unnamed;
  if (files.length > 1) throw new Error(`Multiple workflows declare the name '${name}'`);
  return files[0] ?? null;
}

/**
 * A project workflow by name when the project holds two copies of its root pack. Discovery
 * loads neither copy and lists the project's other workflows, so the lookup skips the
 * nested copy as discovery does, and finds a loose file of its folder by declared name. A
 * `P/<name>` path, or a name that nothing else answers to and a copy declares, is refused:
 * a save or delete must not pick a copy. Failing that, a malformed
 * folder of either copy that answers to the name throws its load error, as with a single pack.
 */
async function findBesideTwoCopies(
  projectRoot: string,
  workflowsRoot: string,
  name: string,
  twoCopies: AmbiguousSourcePackError
): Promise<RawWorkflowFile | null> {
  const pack = twoCopies.packName;
  // A name under the nested copy's folder reaches its files through the flat lookup.
  // Lowercased, as pack names are: a case-insensitive disk opens that folder under any spelling.
  if (name.toLowerCase().startsWith(`${pack}/`)) throw twoCopies;
  // Another pack's malformed folder answers only if no loose file does: discovery lists the
  // loose file and reports the folder.
  let folderError: PackagedWorkflowFolderError | undefined;
  let found: RawWorkflowFile | null = null;
  try {
    found = await findWorkflowAt(workflowsRoot, name, pack);
  } catch (error) {
    if (!(error instanceof PackagedWorkflowFolderError)) throw error;
    folderError = error;
  }
  found ??= await findLooseInNestedCopy(workflowsRoot, pack, name);
  if (found !== null) return found;
  if (folderError !== undefined) throw folderError;
  const matches: PackagedMatches = { files: [], folderErrors: [] };
  await collectPackMatches(pack, projectRoot, name, matches);
  await collectPackMatches(pack, join(workflowsRoot, pack), name, matches);
  if (matches.files.length > 0) throw twoCopies;
  return singleMatch(matches, name);
}

/**
 * The folder a project's workflow files live in, the one a save or delete may act in:
 * the project's workflow folder, or the whole root when the root is itself a pack folder
 * (`sourcePackFolder`, as `findProjectWorkflowAt` and discovery read it). With two copies of
 * the root pack it is the workflow folder: every path `findBesideTwoCopies` returns is under it.
 */
export async function projectWorkflowsBound(projectRoot: string): Promise<string> {
  const pack = await projectPackFolder(projectRoot);
  return pack !== null && !(pack instanceof AmbiguousSourcePackError)
    ? pack.dir
    : join(projectRoot, getWorkflowFolderSearchPaths()[0]);
}

/**
 * A project workflow by name: under the project's workflow folder, or, when the project
 * root is itself a pack folder (`sourcePackFolder`), in that pack, as discovery lists it.
 * A name both hold is refused, as two packaged matches are: discovery loads neither, and
 * a save or delete must not pick one.
 */
export async function findProjectWorkflowAt(
  projectRoot: string,
  name: string
): Promise<RawWorkflowFile | null> {
  const workflowsRoot = join(projectRoot, getWorkflowFolderSearchPaths()[0]);
  const pack = await projectPackFolder(projectRoot);
  if (pack instanceof AmbiguousSourcePackError) {
    return findBesideTwoCopies(projectRoot, workflowsRoot, name, pack);
  }
  const found = await findWorkflowAt(workflowsRoot, name);
  if (pack === null) return found;
  const matches: PackagedMatches = { files: [], folderErrors: [] };
  await collectPackMatches(pack.name, pack.dir, name, matches);
  if (found !== null && matches.files.length > 0) {
    throw new Error(
      `Multiple workflows declare the name '${name}': ${found.absolutePath} and ${matches.files[0].absolutePath}`
    );
  }
  return found ?? singleMatch(matches, name);
}

export async function findWorkflowAt(
  workflowsRoot: string,
  name: string,
  skipPack?: string
): Promise<RawWorkflowFile | null> {
  return (
    (await findFlatWorkflowAt(workflowsRoot, name)) ??
    (await findPackagedWorkflowAt(workflowsRoot, name, skipPack))
  );
}

export function isBundledWorkflowsRoot(workflowsRoot: string): boolean {
  return resolve(workflowsRoot) === resolve(getBundledWorkflowsPath());
}

export function findBundledWorkflow(name: string): WorkflowFile | null {
  const direct = BUNDLED_WORKFLOWS[name];
  if (direct !== undefined) {
    const filename = `${name}.yaml`;
    const parsed = parseWorkflow(direct, filename, providerRegistry);
    const declared = declaredName(parsed);
    if (declared === undefined || declared === name) {
      return { filename, parsed, content: direct };
    }
  }

  let match: WorkflowFile | null = null;
  for (const [filenameStem, content] of Object.entries(BUNDLED_WORKFLOWS)) {
    if (filenameStem === name) continue;
    const filename = `${filenameStem}.yaml`;
    const parsed = parseWorkflow(content, filename, providerRegistry);
    if (parsed.workflow?.name !== name) continue;
    if (match !== null) throw new Error(`Multiple bundled workflows declare the name '${name}'`);
    match = { filename, parsed, content };
  }
  return match;
}

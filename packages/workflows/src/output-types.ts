/**
 * `archon workflow types`: the TypeScript a workflow's scripts read its node outputs as,
 * generated from each node's `output_format`. The YAML owns the shape; the generated
 * file is committed, and check mode fails when it no longer matches.
 *
 * It reads workflow files as authored, before include expansion, so a node is emitted
 * once, under the workflow file that declares it, however many workflows include it.
 */
import { mkdir, readFile, realpath, stat, writeFile } from 'fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import * as archonPaths from '@archon/paths';
import { isPathInside } from '@archon/paths';
import {
  convertOutputSchema,
  indent,
  literal,
  propertyKey,
  quote,
  UnsupportedSchemaError,
  type SchemaLiteral,
} from './output-types/schema-to-ts';
import type { AuthoredDagNode, AuthoredNode, WorkflowLoadError, WorkflowSource } from './schemas';
import { isIncludeDirective, isLoopGroupNode, isOutputFormatEnforced, isWaitNode } from './schemas';
import type { WorkflowDefinition } from './schemas/workflow';
import { parseWorkflow } from './loader';
import {
  loadPackWorkflowAt,
  loadPackWorkflows,
  loadWorkflowsFromDir,
  type ParsedWorkflowFile,
  type WorkflowParseContext,
} from './workflow-discovery/load-dir';
import { PACK_DECLARATION_PATH, PACK_SHARED_DIRECTORY } from './packaged-workflow';
import { PLUGIN_MANIFEST_FILE } from '@archon/plugin-manifest';
import { sourcePackFolder } from './workflow-source/source-pack';
import { isYamlFile, readScopePacks } from './workflow-discovery/pack-layout';
import { liveFiles } from './workflow-discovery/files';
import { shellWord } from '@archon/paths/shell-word';

/** Where a pack's generated types live, relative to the pack directory. */
export const PACK_OUTPUT_TYPES_FILE = join('.shared', 'outputs.generated.ts');

export interface OutputTypesOptions {
  /** The project whose `.archon/workflows` a name target resolves in, before the Archon home's. */
  readonly cwd: string;
  /** Where a relative path target and `out` are read from; defaults to `cwd`. */
  readonly targetCwd?: string;
  /** A pack name or directory, a workflow name, or a workflow file or folder path. */
  readonly target: string;
  /** The file to write. Required unless the target is a pack. */
  readonly out?: string;
  /** Compare instead of writing. */
  readonly check: boolean;
  /** Names (never values) from the project config's `env:` section. */
  readonly envVarNames?: readonly string[];
}

export interface OutputTypesResult {
  readonly path: string;
  /**
   * `written` and `unchanged` are a generating run's outcomes; `current` and `stale`
   * are a check's. A check reports a missing file as `stale`.
   */
  readonly status: 'written' | 'unchanged' | 'current' | 'stale';
  readonly workflows: number;
  readonly nodes: number;
  /** For the operator: the target came from the Archon home while project files did not load. */
  readonly notice?: string;
}

interface NodeTypes {
  readonly id: string;
  readonly type: string;
  readonly enums: ReadonlyMap<string, readonly SchemaLiteral[]>;
}

interface WorkflowTypes {
  readonly name: string;
  readonly nodes: readonly NodeTypes[];
}

interface Selection {
  /** The target that selects these workflows again when run from the project. */
  readonly target: string;
  readonly workflows: readonly WorkflowDefinition[];
  readonly defaultOut?: string;
  readonly notice?: string;
}

/** `target` names no pack, workflow, file or folder, or several workflows. */
export class OutputTypesTargetError extends Error {
  constructor(
    readonly names: 'none' | 'several',
    message: string
  ) {
    super(message);
    this.name = 'OutputTypesTargetError';
  }
}

/** One node's type, or the error naming the workflow, the node and the keyword that stops it. */
function nodeTypes(workflowName: string, id: string, schema: unknown): NodeTypes {
  try {
    return { id, ...convertOutputSchema(schema) };
  } catch (error) {
    if (!(error instanceof UnsupportedSchemaError)) throw error;
    throw new Error(
      `Workflow '${workflowName}', node '${id}': output_format ${error.message}. ` +
        'No type is generated for a schema that cannot be stated exactly.',
      { cause: error }
    );
  }
}

/** Whether the author declared this node's output: a wait's schema is the engine's own. */
function declaresOutput(node: AuthoredDagNode): boolean {
  return node.output_format !== undefined && isOutputFormatEnforced(node) && !isWaitNode(node);
}

/**
 * Every node of `workflow` that declares an enforced `output_format`, in declaration
 * order, loop-group bodies included. An `include:` names nodes another workflow file
 * declares, so it contributes none here.
 */
function declaredOutputs(workflow: WorkflowDefinition): NodeTypes[] {
  const found: NodeTypes[] = [];
  const visit = (nodes: readonly AuthoredNode[]): void => {
    for (const node of nodes) {
      if (isIncludeDirective(node)) continue;
      if (declaresOutput(node)) {
        if (found.some(other => other.id === node.id)) {
          throw new Error(
            `Workflow '${workflow.name}' declares output_format on two nodes with the id '${node.id}'.`
          );
        }
        found.push(nodeTypes(workflow.name, node.id, node.output_format));
      }
      if (isLoopGroupNode(node)) visit(node.loop_group.nodes);
    }
  };
  visit(workflow.nodes);
  return found;
}

/**
 * Authored text placed in a generated comment. A `*\/` would close the JSDoc comment and a
 * line break would end the line comment, so neither survives as written.
 */
function commentText(text: string): string {
  return text.replaceAll('*/', '*\\/').replace(/[\r\n\u2028\u2029]+/g, ' ');
}

function renderMap(entries: readonly (readonly [string, string])[], separator: string): string {
  const members = entries.map(([key, value]) => `${propertyKey(key)}: ${value}${separator}`);
  return `{\n${indent(members.join('\n'))}\n}`;
}

/** The generated file. Deterministic: workflows by name, nodes and fields in YAML order. */
export function renderOutputTypes(
  command: string,
  workflows: readonly WorkflowDefinition[]
): { content: string; workflows: number; nodes: number } {
  const names = new Set<string>();
  for (const { name } of workflows) {
    if (names.has(name)) throw new Error(`Two workflow files declare the name '${name}'.`);
    names.add(name);
  }
  const typed: WorkflowTypes[] = workflows
    .map(workflow => ({ name: workflow.name, nodes: declaredOutputs(workflow) }))
    .filter(workflow => workflow.nodes.length > 0)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (typed.length === 0) {
    throw new Error('No node declares an output_format, so there is no type to generate.');
  }
  const outputs = renderMap(
    typed.map(({ name, nodes }) => [
      name,
      renderMap(
        nodes.map(node => [node.id, node.type]),
        ';'
      ),
    ]),
    ';'
  );
  const enums = renderMap(
    typed
      .map(({ name, nodes }) => ({ name, nodes: nodes.filter(node => node.enums.size > 0) }))
      .filter(({ nodes }) => nodes.length > 0)
      .map(({ name, nodes }) => [
        name,
        renderMap(
          nodes.map(node => [
            node.id,
            renderMap(
              [...node.enums].map(([path, values]) => [
                path,
                `[${values.map(literal).join(', ')}]`,
              ]),
              ','
            ),
          ]),
          ','
        ),
      ]),
    ','
  );
  const content = `// Generated by \`${commentText(command)}\` from each node's output_format. Do not edit.
// Change the workflow YAML and rerun the command; with --check it fails while this file is stale.

/** Each workflow's node outputs, as the node's \`output_format\` declares them. */
export interface WorkflowOutputs ${outputs}

/** One node's output, for example \`NodeOutput<${commentText(quote(typed[0]?.name ?? ''))}, ${commentText(quote(typed[0]?.nodes[0]?.id ?? ''))}>\`. */
export type NodeOutput<
  W extends keyof WorkflowOutputs,
  N extends keyof WorkflowOutputs[W],
> = WorkflowOutputs[W][N];

/**
 * The values of every \`enum\` in those schemas, by workflow, node and schema path:
 * \`.\` enters a property, \`.*\` a record's values, \`{}\` an object's keys
 * (\`propertyNames\`), \`[]\` an array's items, \`anyOf[n]\` an alternative, and \`$\`
 * is the schema itself.
 */
export const OUTPUT_ENUMS = ${enums} as const;
`;
  return {
    content,
    workflows: typed.length,
    nodes: typed.reduce((count, workflow) => count + workflow.nodes.length, 0),
  };
}

function formatLoadErrors(errors: readonly WorkflowLoadError[]): string {
  return errors.map(error => `  ${error.filename}: ${error.error}`).join('\n');
}

async function existingRealPath(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** A workflows folder a target resolves in. */
interface TargetScope {
  readonly root: string;
  readonly source: Extract<WorkflowSource, 'project' | 'global'>;
}

/** A pack directory's workflows, or undefined when the directory holds no workflow folder. */
async function selectPack(
  context: WorkflowParseContext,
  source: TargetScope['source'],
  packPath: string,
  target: string
): Promise<Selection | undefined> {
  const name = basename(packPath);
  const { files, errors } = await loadPackWorkflows(
    { ...context, pack: name, source, label: name },
    packPath
  );
  if (errors.length > 0) {
    throw new Error(
      `Pack '${name}' has workflows that do not load, so its types would be incomplete:\n${formatLoadErrors(errors)}`
    );
  }
  if (files.length === 0) return undefined;
  return {
    target,
    workflows: files.map(file => file.parsed.workflow),
    defaultOut: join(packPath, PACK_OUTPUT_TYPES_FILE),
  };
}

/** Every workflow file of the scope as authored, flat and packaged, with its load errors. */
async function loadScopeWorkflows(
  context: WorkflowParseContext,
  { root, source }: TargetScope
): Promise<{ parsed: ParsedWorkflowFile[]; errors: WorkflowLoadError[] }> {
  const flat = await loadWorkflowsFromDir(context, root);
  const parsed = [...flat.workflows.values()];
  const scope = await readScopePacks(liveFiles, root);
  const errors = [...flat.errors, ...scope.errors];
  for (const pack of scope.packs) {
    const loaded = await loadPackWorkflows(
      { ...context, pack: pack.name, source, label: pack.name },
      pack.path
    );
    parsed.push(...loaded.files.map(file => file.parsed));
    errors.push(...loaded.errors);
  }
  return { parsed, errors };
}

/** Whether `folderPath` is the folder that holds the workflow's file. */
async function isWorkflowFolder(entry: ParsedWorkflowFile, folderPath: string): Promise<boolean> {
  if (entry.filePath === undefined) return false;
  const file = await existingRealPath(entry.filePath);
  return file !== undefined && dirname(file) === folderPath;
}

/**
 * One workflow file. A file in a pack's `<pack>/[<group>/]<workflow>/` folder loads as pack discovery
 * loads it, with its pack's settings and schemas, so a folder discovery refuses is refused
 * here too. Any other file is parsed alone, with no pack.
 */
async function selectFile(
  context: WorkflowParseContext,
  workflowsRoot: string,
  filePath: string,
  target: string
): Promise<Selection> {
  // Pack membership follows the path as written: discovery reads a workflow folder that
  // links elsewhere as part of the pack it sits in, so the file's real path would lose it.
  // The pack is the folder's parent, or one further up for a grouped workflow folder. A
  // file whose folder's parent is the workflows root or above it is a flat or grouped
  // project file, so nothing further up is asked.
  const folder = dirname(filePath);
  const root = (await existingRealPath(workflowsRoot)) ?? workflowsRoot;
  const candidates = [
    { packDir: dirname(folder), workflow: basename(folder) },
    {
      packDir: dirname(dirname(folder)),
      workflow: `${basename(dirname(folder))}/${basename(folder)}`,
    },
  ];
  for (const { packDir, workflow } of candidates) {
    const packPath = (await existingRealPath(packDir)) ?? packDir;
    const pack = await packHolding(workflowsRoot, packPath);
    if (pack === undefined) {
      if (isPathInside(packPath, root, { includeRoot: true })) break;
      continue;
    }
    const loaded = await loadPackWorkflowAt(
      { ...context, pack: pack.name, source: 'project', label: pack.name },
      pack.path,
      workflow,
      basename(filePath)
    );
    if (loaded !== undefined && 'parsed' in loaded)
      return { target, workflows: [loaded.parsed.workflow] };
    throw new Error(
      `Workflow file '${filePath}' does not load: ${loaded?.error ?? `it is not the workflow of pack '${pack.name}' folder '${workflow}'`}`
    );
  }
  const content = await readFile(filePath, 'utf-8');
  const parsed = parseWorkflow(content, basename(filePath), context);
  if (!parsed.workflow)
    throw new Error(`Workflow file '${filePath}' does not load: ${parsed.error.error}`);
  return { target, workflows: [parsed.workflow] };
}

/**
 * The pack whose folder is `packPath`, a real path: a pack of the project scope, matched
 * through symlinked packs, or a folder elsewhere that marks itself a pack. Undefined for
 * any other folder, such as the workflows root, a one-level group, or a pack's group folder.
 */
async function packHolding(
  workflowsRoot: string,
  packPath: string
): Promise<{ name: string; path: string } | undefined> {
  for (const pack of (await readScopePacks(liveFiles, workflowsRoot)).packs) {
    if ((await existingRealPath(pack.path)) === packPath) return pack;
  }
  const root = (await existingRealPath(workflowsRoot)) ?? workflowsRoot;
  if (packPath === root || dirname(packPath) === root) return undefined;
  const markers = await Promise.all(
    [PACK_DECLARATION_PATH, PACK_SHARED_DIRECTORY, PLUGIN_MANIFEST_FILE].map(marker =>
      existingRealPath(join(packPath, marker))
    )
  );
  if (markers.every(marker => marker === undefined)) return undefined;
  return { name: (await sourcePackFolder(packPath))?.name ?? basename(packPath), path: packPath };
}

/**
 * One workflow of the scope, by name or by the real path of its folder, or the scope's load
 * errors when it holds none.
 */
async function selectWorkflow(
  context: WorkflowParseContext,
  scope: TargetScope,
  target: string,
  folderPath: string | undefined
): Promise<{ workflow: WorkflowDefinition } | { errors: readonly WorkflowLoadError[] }> {
  const { parsed, errors } = await loadScopeWorkflows(context, scope);
  const matches: ParsedWorkflowFile[] = [];
  for (const entry of parsed) {
    const matched =
      folderPath === undefined
        ? entry.workflow.name === target
        : await isWorkflowFolder(entry, folderPath);
    if (matched) matches.push(entry);
  }
  const [match] = matches;
  if (matches.length > 1)
    throw new OutputTypesTargetError(
      'several',
      `'${target}' names ${String(matches.length)} workflows in ${scope.root}; name one file.${brokenFiles(errors)}`
    );
  return match === undefined ? { errors } : { workflow: match.workflow };
}

function brokenFiles(errors: readonly WorkflowLoadError[]): string {
  return errors.length > 0
    ? `\nThese workflow files did not load:\n${formatLoadErrors(errors)}`
    : '';
}

function looksLikePath(target: string): boolean {
  return isAbsolute(target) || target.startsWith('.') || /[\\/]/.test(target) || isYamlFile(target);
}

/**
 * `path` as the generated header names it: relative to the project, with `/` on every
 * platform, so the header is the same wherever the command ran.
 */
function projectPath(cwd: string, path: string): string {
  return relative(cwd, path).split(sep).join('/');
}

/** A path target as the header names it, spelled so it is read as a path again. */
function pathTarget(cwd: string, path: string): string {
  const target = projectPath(cwd, path);
  return looksLikePath(target) ? target : `./${target}`;
}

/**
 * `path` through the real path of its nearest existing folder. Write and check spell it
 * the same way whether or not its missing folders have been created yet.
 */
async function stablePath(path: string): Promise<string> {
  const real = await existingRealPath(path);
  if (real !== undefined) return real;
  const parent = dirname(path);
  return parent === path ? path : join(await stablePath(parent), basename(path));
}

/** A path target's real path: read from the invoking directory, then from the project. */
/** The path target as written, resolved but not through its links, where it exists. */
async function authoredPath(options: OutputTypesOptions, cwd: string): Promise<string | undefined> {
  for (const base of [options.targetCwd ?? cwd, cwd]) {
    const path = resolve(base, options.target);
    if ((await existingRealPath(path)) !== undefined) return path;
  }
  return undefined;
}

async function resolveTargetPath(
  options: OutputTypesOptions,
  cwd: string
): Promise<string | undefined> {
  const { target } = options;
  if (!looksLikePath(target)) return undefined;
  const targetPath =
    (await existingRealPath(resolve(options.targetCwd ?? cwd, target))) ??
    (await existingRealPath(resolve(cwd, target)));
  if (targetPath === undefined)
    throw new OutputTypesTargetError('none', `No file or directory at '${target}'.`);
  return targetPath;
}

/** The pack folder `target` names in the scope. */
async function selectNamedPack(
  context: WorkflowParseContext,
  projectRoot: string,
  { root, source }: TargetScope,
  target: string,
  cwd: string
): Promise<Selection | undefined> {
  const packPath = await existingRealPath(join(root, target));
  if (packPath === undefined || !(await stat(packPath)).isDirectory()) return undefined;
  return await selectPack(context, source, packPath, await packTarget(projectRoot, packPath, cwd));
}

/**
 * How the header names a pack, whichever way the caller did: a pack of the project by its
 * name, any other, one of the Archon home included, by its path.
 */
async function packTarget(projectRoot: string, packPath: string, cwd: string): Promise<string> {
  return dirname(packPath) === (await existingRealPath(projectRoot))
    ? basename(packPath)
    : pathTarget(cwd, packPath);
}

/**
 * What a path target selects as it stands: the workflow file, or the pack in the directory.
 * Undefined for any other directory, which may be a workflow's folder in a scope.
 */
async function selectPath(
  context: WorkflowParseContext,
  projectRoot: string,
  targetPath: string,
  options: OutputTypesOptions,
  cwd: string
): Promise<Selection | undefined> {
  if (!(await stat(targetPath)).isDirectory()) {
    const writtenPath = (await authoredPath(options, cwd)) ?? targetPath;
    return await selectFile(context, projectRoot, writtenPath, pathTarget(cwd, targetPath));
  }
  const rerunTarget = await packTarget(projectRoot, targetPath, cwd);
  return await selectPack(context, 'project', targetPath, rerunTarget);
}

/**
 * What the scope holds for a name, or for a workflow's folder at `targetPath`; its load
 * errors when it holds nothing.
 */
async function selectInScope(
  context: WorkflowParseContext,
  projectRoot: string,
  scope: TargetScope,
  target: string,
  targetPath: string | undefined,
  cwd: string
): Promise<Selection | { errors: readonly WorkflowLoadError[] }> {
  // A bare word is a pack of the scope before it is a workflow name.
  if (targetPath === undefined) {
    const pack = await selectNamedPack(context, projectRoot, scope, target, cwd);
    if (pack !== undefined) return pack;
  }
  const found = await selectWorkflow(context, scope, target, targetPath);
  if ('errors' in found) return found;
  const rerunTarget = targetPath === undefined ? target : pathTarget(cwd, targetPath);
  return { target: rerunTarget, workflows: [found.workflow] };
}

/** What `target` selects: a path as it stands, else a name or folder of the project, then of the Archon home. */
async function select(options: OutputTypesOptions, cwd: string): Promise<Selection> {
  const { target } = options;
  const [workflowFolder] = archonPaths.getWorkflowFolderSearchPaths();
  if (workflowFolder === undefined) throw new Error('No workflow folder is configured.');
  const projectRoot = join(cwd, workflowFolder);
  const scopes: readonly TargetScope[] = [
    { root: projectRoot, source: 'project' },
    { root: archonPaths.getHomeWorkflowsPath(), source: 'global' },
  ];
  const context: WorkflowParseContext = {
    files: liveFiles,
    configuredEnvNames: new Set([
      ...archonPaths.getArchonEnvNames(cwd),
      ...(options.envVarNames ?? []),
    ]),
  };
  const targetPath = await resolveTargetPath(options, cwd);
  const byPath = targetPath && (await selectPath(context, projectRoot, targetPath, options, cwd));
  if (byPath) return byPath;
  const errors: WorkflowLoadError[] = [];
  for (const scope of scopes) {
    const found = await selectInScope(context, projectRoot, scope, target, targetPath, cwd);
    if ('errors' in found) {
      errors.push(...found.errors);
      continue;
    }
    if (errors.length === 0) return found;
    // One of the broken project files may be the one the target means, so they are named.
    const notice = `Read '${target}' from ${scope.root}, not from ${projectRoot}.${brokenFiles(errors)}`;
    return { ...found, notice };
  }
  throw new OutputTypesTargetError(
    'none',
    `No pack or workflow '${target}' in ${scopes.map(scope => scope.root).join(' or ')}.${brokenFiles(errors)}`
  );
}

/** Generate, or with `check` compare, the output types of the pack or workflow `target` names. */
export async function generateOutputTypes(options: OutputTypesOptions): Promise<OutputTypesResult> {
  // Real paths, so the header's relative paths agree with the ones `select` resolved.
  const cwd = await realpath(options.cwd);
  const selection = await select(options, cwd);
  const path =
    options.out !== undefined
      ? resolve(options.targetCwd ?? options.cwd, options.out)
      : selection.defaultOut;
  if (path === undefined) {
    throw new Error(
      `'${options.target}' is one workflow, not a pack, so it has no default file. Pass --out <file>.`
    );
  }
  const out =
    path === selection.defaultOut
      ? ''
      : ` --out ${shellWord(projectPath(cwd, await stablePath(path)))}`;
  const command = `archon workflow types ${shellWord(selection.target)}${out}`;
  const rendered = renderOutputTypes(command, selection.workflows);
  const details = {
    workflows: rendered.workflows,
    nodes: rendered.nodes,
    ...(selection.notice !== undefined ? { notice: selection.notice } : {}),
  };
  let existing: string | undefined;
  try {
    existing = await readFile(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  // A checkout that converts line endings, as git does on Windows by default, hands the
  // committed file back with CRLF. The generator writes LF, so compare on LF.
  const same = existing?.replaceAll('\r\n', '\n') === rendered.content;
  if (options.check) return { path, status: same ? 'current' : 'stale', ...details };
  if (same) return { path, status: 'unchanged', ...details };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, rendered.content);
  return { path, status: 'written', ...details };
}

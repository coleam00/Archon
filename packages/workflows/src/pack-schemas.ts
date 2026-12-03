import { readdir, readFile } from 'fs/promises';
import { join } from 'path';
import { locateYamlError, parseYaml } from './loader/yaml';
import { isValidWorkflowFolderSegment, PACK_SHARED_SCHEMAS_PATH } from './packaged-workflow';
import type { WorkflowPack } from './schemas/pack-settings';
import { loadPackDeclaration } from './pack-settings';

type PackSchemaEntry = { schema: Record<string, unknown> } | { error: string };
export type PackSchemaCatalog = ReadonlyMap<string, PackSchemaEntry>;

export interface PackParseContext {
  readonly pack: WorkflowPack;
  readonly schemas: PackSchemaCatalog;
  /** Discovery tracks references across every workflow, including files with load errors. */
  readonly namedSchemas?: Set<string>;
}

export class PackSchemaReadError extends Error {
  constructor(path: string, cause: unknown) {
    super(`Cannot read schema folder '${path}': ${(cause as Error).message}`, { cause });
    this.name = 'PackSchemaReadError';
  }
}

export function packSchemaName(path: string): string | undefined {
  const prefix = `${PACK_SHARED_SCHEMAS_PATH}/`;
  if (!path.startsWith(prefix) || !path.endsWith('.yaml')) return undefined;
  const name = path.slice(prefix.length, -'.yaml'.length);
  return isValidWorkflowFolderSegment(name) ? name : undefined;
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parsePackSchema(text: string, label: string): PackSchemaEntry {
  try {
    const schema = parseYaml(text);
    return isMapping(schema) ? { schema } : { error: `Schema '${label}' must hold a mapping` };
  } catch (error) {
    const position = locateYamlError(text);
    const diagnostic = position
      ? `:${position.line}:${position.col}: ${position.reason}`
      : `: ${(error as Error).message}`;
    return { error: `Invalid YAML in schema '${label}'${diagnostic}` };
  }
}

export function parsePackSchemas(
  files: Iterable<readonly [string, string]>,
  label: string
): PackSchemaCatalog {
  const schemas = new Map<string, PackSchemaEntry>();
  for (const [path, text] of files) {
    const name = packSchemaName(path);
    if (name !== undefined) schemas.set(name, parsePackSchema(text, `${label}/${path}`));
  }
  return schemas;
}

export async function loadPackSchemas(packPath: string): Promise<PackSchemaCatalog> {
  const directory = join(packPath, PACK_SHARED_SCHEMAS_PATH);
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw new PackSchemaReadError(directory, error);
  }
  const schemas = new Map<string, PackSchemaEntry>();
  for (const entry of entries.sort()) {
    const name = packSchemaName(`${PACK_SHARED_SCHEMAS_PATH}/${entry}`);
    if (name === undefined) continue;
    const path = join(directory, entry);
    try {
      schemas.set(name, parsePackSchema(await readFile(path, 'utf-8'), path));
    } catch (error) {
      schemas.set(name, { error: `Cannot read schema '${path}': ${(error as Error).message}` });
    }
  }
  return schemas;
}

export async function loadPackParseContext(
  path: string,
  pack: Pick<WorkflowPack, 'key' | 'source' | 'published'>,
  label = pack.key
): Promise<{ context: PackParseContext; warnings: readonly string[] }> {
  const { warnings = [], ...declaration } = await loadPackDeclaration(path, label);
  const schemas = await loadPackSchemas(path);
  return { context: { pack: { ...pack, ...declaration }, schemas }, warnings };
}

export function unusedSchemaWarnings(
  schemas: PackSchemaCatalog,
  named: ReadonlySet<string>
): string[] {
  return [...schemas].flatMap(([name, entry]) =>
    'error' in entry && !named.has(name) ? [entry.error] : []
  );
}

export function resolveNamedSchemas(
  nodes: readonly unknown[],
  context?: PackParseContext
): string | null {
  let error: string | null = null;
  for (const node of nodes) {
    if (!isMapping(node)) continue;
    const schemaError = resolveNodeOutputSchema(node, context);
    error ??= schemaError;
    if (isMapping(node.loop_group) && Array.isArray(node.loop_group.nodes)) {
      const bodyError = resolveNamedSchemas(node.loop_group.nodes, context);
      error ??= bodyError;
    }
  }
  return error;
}

function resolveNodeOutputSchema(
  node: Record<string, unknown>,
  context: PackParseContext | undefined
): string | null {
  const name = node.output_format;
  if (typeof name !== 'string') return null;
  context?.namedSchemas?.add(name);
  const label = typeof node.id === 'string' ? `Node '${node.id}'` : 'Node';
  if (context === undefined)
    return `${label}: output_format names schema '${name}', but named schemas need a packaged workflow`;
  const folder = `${context.pack.key}/${PACK_SHARED_SCHEMAS_PATH}`;
  if (!isValidWorkflowFolderSegment(name))
    return `${label}: invalid schema name '${name}': name a file in '${folder}' without its .yaml extension`;
  const entry = context.schemas.get(name);
  if (entry === undefined)
    return `${label}: schema '${name}' not found at '${folder}/${name}.yaml'`;
  if ('error' in entry) return `${label}: ${entry.error}`;
  node.output_format = structuredClone(entry.schema);
  return null;
}

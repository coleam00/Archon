import { locateYamlError, parseYaml } from './loader/yaml';
import { isValidWorkflowFolderSegment, PACK_SHARED_SCHEMAS_PATH } from './packaged-workflow';
export { packSchemaName } from './pack-files';
import {
  listPackDirectory,
  packFilePath,
  packSchemaName,
  readEmbeddedPackFile,
  readPackFile,
  sharedSchemaPath,
  type DirectoryPackFiles,
  type EmbeddedPackFiles,
  type PackFile,
  type PackFiles,
} from './pack-files';
import type { WorkflowPack } from './schemas/pack-settings';
import { loadPackDeclaration } from './pack-settings';
import { compileOutputSchema } from './structured-output';
import { createLogger } from '@archon/paths';

/** Lazy logger, under the discovery name pack warnings have always carried. */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.discovery');
  return cachedLog;
}

type PackSchemaEntry = { readonly schema: Record<string, unknown> } | { readonly error: string };

/**
 * A pack's named output schemas, read once per pack through the pack-file lookup. Each
 * entry stands alone: a broken file is an error only for the workflows that name it, and a
 * folder that cannot be listed is an error only for workflows that name any schema.
 */
export interface PackSchemaCatalog {
  /** The schema folder, as an error names it. */
  readonly folder: string;
  readonly entries: ReadonlyMap<string, PackSchemaEntry>;
  /** Why the folder could not be listed, when it could not. */
  readonly folderError?: string;
}

export interface PackParseContext {
  readonly pack: WorkflowPack;
  readonly schemas: PackSchemaCatalog;
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** One schema file's text as a usable schema, or the reason it is not one, naming `path`. */
function parsePackSchema(text: string, path: string): PackSchemaEntry {
  let schema: unknown;
  try {
    schema = parseYaml(text);
  } catch (error) {
    const position = locateYamlError(text);
    const diagnostic = position
      ? `:${position.line}:${position.col}: ${position.reason}`
      : `: ${(error as Error).message}`;
    return { error: `Invalid YAML in schema '${path}'${diagnostic}` };
  }
  if (!isMapping(schema)) return { error: `Schema '${path}' must hold a mapping` };
  const compileError = compileOutputSchema(schema);
  if (compileError !== null) {
    return { error: `Schema '${path}' is not a usable JSON Schema: ${compileError}` };
  }
  return { schema };
}

function catalogEntry(file: PackFile): PackSchemaEntry | undefined {
  if (file.kind === 'found') return parsePackSchema(file.content, file.path);
  return file.kind === 'unreadable' ? { error: file.message } : undefined;
}

/**
 * Read a pack's schema folder through the pack-file lookup. Never throws for a pack's own
 * files: what cannot be read is recorded on the entry or the folder, to fail only the
 * workflows that name it.
 */
export async function loadPackSchemas(files: PackFiles): Promise<PackSchemaCatalog> {
  if (files.kind === 'embedded') return embeddedPackSchemas(files);
  const folder = packFilePath(files, PACK_SHARED_SCHEMAS_PATH);
  const listing = await listPackDirectory(files, PACK_SHARED_SCHEMAS_PATH);
  if ('problem' in listing) {
    return { folder, entries: new Map(), folderError: listing.problem.message };
  }
  const entries = new Map<string, PackSchemaEntry>();
  for (const name of schemaNames(listing.names)) {
    const entry = catalogEntry(await readPackFile(files, sharedSchemaPath(name)));
    if (entry !== undefined) entries.set(name, entry);
  }
  return { folder, entries };
}

/** `loadPackSchemas` for a binary's embedded pack, which parsing reads synchronously. */
export function embeddedPackSchemas(files: EmbeddedPackFiles): PackSchemaCatalog {
  const prefix = `${PACK_SHARED_SCHEMAS_PATH}/`;
  const names = Object.keys(files.files).flatMap(path =>
    path.startsWith(prefix) ? [path.slice(prefix.length)] : []
  );
  const entries = new Map<string, PackSchemaEntry>();
  for (const name of schemaNames(names)) {
    const entry = catalogEntry(readEmbeddedPackFile(files, sharedSchemaPath(name)));
    if (entry !== undefined) entries.set(name, entry);
  }
  return { folder: packFilePath(files, PACK_SHARED_SCHEMAS_PATH), entries };
}

function schemaNames(filenames: readonly string[]): string[] {
  return filenames.flatMap(filename => {
    const name = packSchemaName(`${PACK_SHARED_SCHEMAS_PATH}/${filename}`);
    return name === undefined ? [] : [name];
  });
}

/**
 * A pack folder's parse context: its settings declaration and its schemas. An invalid
 * declaration throws `PackSettingsError`, which fails every workflow of the pack; the
 * schemas never throw.
 */
export async function loadPackParseContext(
  files: DirectoryPackFiles,
  pack: Pick<WorkflowPack, 'key' | 'source' | 'published'>,
  label = pack.key
): Promise<{ context: PackParseContext; warnings: readonly string[] }> {
  const { warnings = [], ...declaration } = await loadPackDeclaration(files.root, label);
  const schemas = await loadPackSchemas(files);
  warnUnusableSchemas(label, schemas);
  return { context: { pack: { ...pack, ...declaration }, schemas }, warnings };
}

/**
 * Report a catalog's unusable schemas once, through the discovery logger. A workflow that
 * names one fails with the same diagnostic; one that no workflow names is only this warning.
 */
export function warnUnusableSchemas(pack: string, catalog: PackSchemaCatalog): void {
  if (catalog.folderError !== undefined) {
    getLog().warn({ pack, error: catalog.folderError }, 'pack_schemas_unreadable');
  }
  for (const [name, entry] of catalog.entries) {
    if ('error' in entry) getLog().warn({ pack, name, error: entry.error }, 'pack_schema_unusable');
  }
}

/**
 * Replace each node's string `output_format` with a copy of the pack schema it names, so no
 * step carries a schema name past load. Returns the first error, which names the node.
 */
export function resolveNamedSchemas(
  nodes: readonly unknown[],
  context?: PackParseContext
): string | null {
  let error: string | null = null;
  for (const node of nodes) {
    if (!isMapping(node)) continue;
    error ??= resolveNodeOutputSchema(node, context);
    if (isMapping(node.loop_group) && Array.isArray(node.loop_group.nodes)) {
      error ??= resolveNamedSchemas(node.loop_group.nodes, context);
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
  const label = typeof node.id === 'string' ? `Node '${node.id}'` : 'Node';
  if (context === undefined)
    return `${label}: output_format names schema '${name}', but named schemas need a packaged workflow`;
  const { folder, entries, folderError } = context.schemas;
  if (!isValidWorkflowFolderSegment(name))
    return `${label}: invalid schema name '${name}': name a file in '${folder}' without its .yaml extension`;
  const entry = entries.get(name);
  if (entry === undefined) {
    return folderError !== undefined
      ? `${label}: schema '${name}' cannot be read: ${folderError}`
      : `${label}: schema '${name}' not found at '${folder}/${name}.yaml'`;
  }
  if ('error' in entry) return `${label}: ${entry.error}`;
  node.output_format = structuredClone(entry.schema);
  return null;
}

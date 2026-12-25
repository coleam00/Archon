import { isMapping, parsePackSchema, type PackSchemaEntry } from './pack-schema-entry';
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
import { createLogger } from '@archon/paths';

/** Lazy logger, under the discovery name pack warnings have always carried. */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.discovery');
  return cachedLog;
}

/**
 * A pack's named output schemas, read once per pack through the pack-file lookup. Each
 * entry stands alone: a broken file is an error only for the workflows that name it, and a
 * folder that cannot be listed is an error only for workflows that name any schema.
 */
export interface PackSchemaCatalog {
  /** The schema folder, as an error names it. */
  readonly folder: string;
  /** Where the schema of a name is read from, as an error names it. */
  readonly schemaPath: (name: string) => string;
  readonly entries: ReadonlyMap<string, PackSchemaEntry>;
  /** Why the folder could not be listed, when it could not. */
  readonly folderError?: string;
}

export interface PackParseContext {
  readonly pack: WorkflowPack;
  readonly schemas: PackSchemaCatalog;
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
  const schemaPath = (name: string): string => packFilePath(files, sharedSchemaPath(name));
  const listing = await listPackDirectory(files, PACK_SHARED_SCHEMAS_PATH);
  if ('problem' in listing) {
    return { folder, schemaPath, entries: new Map(), folderError: listing.problem.message };
  }
  const entries = new Map<string, PackSchemaEntry>();
  for (const name of schemaNames(listing.names)) {
    const entry = catalogEntry(await readPackFile(files, sharedSchemaPath(name)));
    if (entry !== undefined) entries.set(name, entry);
  }
  return { folder, schemaPath, entries };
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
  return {
    folder: packFilePath(files, PACK_SHARED_SCHEMAS_PATH),
    schemaPath: name => packFilePath(files, sharedSchemaPath(name)),
    entries,
  };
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
  const {
    warnings = [],
    groups: _layout,
    ...declaration
  } = await loadPackDeclaration(files.root, label);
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

/** A named-schema failure with its full diagnostic and a path-free public diagnostic. */
export interface NamedSchemaError {
  readonly error: string;
  readonly publicError: string;
}

/**
 * Replace each node's string `output_format` with a copy of the pack schema it names, so no
 * step carries a schema name past load. Returns the first error, which names the node.
 */
export function resolveNamedSchemas(
  nodes: readonly unknown[],
  context?: PackParseContext
): NamedSchemaError | null {
  let error: NamedSchemaError | null = null;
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
): NamedSchemaError | null {
  const name = node.output_format;
  if (typeof name !== 'string') return null;
  const label = typeof node.id === 'string' ? `Node '${node.id}'` : 'Node';
  if (context === undefined) {
    const msg = `${label}: output_format names schema '${name}', but named schemas need a packaged workflow`;
    return { error: msg, publicError: msg };
  }
  const { folder, schemaPath, entries, folderError } = context.schemas;
  if (!isValidWorkflowFolderSegment(name)) {
    return {
      error: `${label}: invalid schema name '${name}': name a file in '${folder}' without its .yaml extension`,
      publicError: `${label}: invalid schema name '${name}': name a file in the pack's schemas folder without its .yaml extension`,
    };
  }
  const entry = entries.get(name);
  if (entry === undefined) {
    return folderError !== undefined
      ? {
          error: `${label}: schema '${name}' cannot be read: ${folderError}`,
          publicError: `${label}: schema '${name}' cannot be read because the pack's schemas folder is unreadable`,
        }
      : {
          error: `${label}: schema '${name}' not found at '${schemaPath(name)}'`,
          publicError: `${label}: schema '${name}' not found in the pack's schemas folder`,
        };
  }
  if ('error' in entry) {
    return {
      error: `${label}: ${entry.error}`,
      publicError: `${label}: schema '${name}' is invalid or unreadable`,
    };
  }
  node.output_format = structuredClone(entry.schema);
  return null;
}

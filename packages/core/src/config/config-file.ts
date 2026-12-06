/**
 * Read one `config.yaml` through its scope's schema (`config-schema.ts`). Every reader of
 * the file goes through here, so a file is accepted or refused the same way whichever
 * reader meets it first.
 *
 * A wrong value for a known key throws `InvalidConfigError`, naming the key path and what
 * was expected. An unknown key, or a key only the other file reads, is returned as a
 * warning: an older and a newer binary may read the same file. Messages carry key paths,
 * never values, because config can hold secrets.
 */
import { readFileSync } from 'fs';
import { readFile } from 'fs/promises';
import type { z } from '@hono/zod-openapi';
// The leaf module, not the package root: admission reads config through here on every
// attempt and must not load the isolation providers.
import { validateWorktreeConfig } from '@archon/isolation/worktree-config';
import { deprecatedQuotaPolicyWarning } from '@archon/workflows/schemas/run-config';
import { createLogger } from '@archon/paths';
import { type ConfigFileScope, configFileSchemas } from './config-schema';
import type { GlobalConfig, RepoConfig } from './config-types';
import {
  ConfigParseError,
  InvalidConfigError,
  isConfigRecord,
  validateAssistantDefaults,
  validateRepositoryAssistantDefaults,
} from './config-validation';

export type { ConfigFileScope };
// The errors a read throws, for callers that import only this module.
export { ConfigParseError, InvalidConfigError };

export interface ConfigWarning {
  /** Dotted key path, such as `concurrency.maxConversationz`. */
  key: string;
  /** `unknown`: no reader knows it. `other-scope`: only the other config file reads it. */
  kind: 'unknown' | 'other-scope';
}

export interface ConfigFileRead<C> {
  config: C;
  warnings: ConfigWarning[];
}

const SCOPE_LABEL = { global: 'Global config', repo: 'Project config' } as const;

/**
 * Parse config text into its top-level map; an empty file is `{}`. Unvalidated: a
 * settings write reads through this so it can repair a bad value. Bun's YAML error names
 * neither the file nor the line, so the message adds the file.
 */
export function parseConfigMapping(
  content: string,
  configPath: string,
  scope: ConfigFileScope
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(content);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigParseError(SCOPE_LABEL[scope], configPath, `is not valid YAML (${reason}).`, {
      cause: error,
    });
  }
  if (parsed === null || parsed === undefined) return {};
  if (!isConfigRecord(parsed)) {
    throw new ConfigParseError(
      SCOPE_LABEL[scope],
      configPath,
      'is not a map of settings at its top level.'
    );
  }
  return parsed;
}

/**
 * A block key written with nothing under it (`streaming:` alone) parses to null; like an
 * absent key, it sets nothing. A null where a value belongs (`maxConversations:` alone)
 * stays, so the schema refuses it.
 */
function withoutEmptyBlocks(
  value: Record<string, unknown>,
  schema: z.ZodType | undefined
): Record<string, unknown> {
  const shape = schema ? objectShape(schema) : undefined;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const field = shape?.[key];
    if (entry === null && field && isBlock(field)) continue;
    out[key] = isConfigRecord(entry) ? withoutEmptyBlocks(entry, field) : entry;
  }
  return out;
}

function isBlock(schema: z.ZodType): boolean {
  return ['object', 'record', 'custom'].includes(core(schema)._zod.def.type);
}

function objectShape(schema: z.ZodType): Record<string, z.ZodType> | undefined {
  const def = core(schema)._zod.def as { type: string; shape?: Record<string, z.ZodType> };
  return def.type === 'object' ? def.shape : undefined;
}

/** The label existing messages use for a block, so a refusal reads as it did per block. */
function blockLabel(key: string | undefined): string {
  if (key === 'tiers' || key === 'aliases') return 'Invalid model binding config';
  return key === undefined ? 'Invalid config' : `Invalid ${key} config`;
}

/** Validate parsed file content, returning the typed config and its warnings. */
export function validateConfigMapping(
  raw: Record<string, unknown>,
  configPath: string,
  scope: 'global'
): ConfigFileRead<GlobalConfig>;
export function validateConfigMapping(
  raw: Record<string, unknown>,
  configPath: string,
  scope: 'repo'
): ConfigFileRead<RepoConfig>;
export function validateConfigMapping(
  raw: Record<string, unknown>,
  configPath: string,
  scope: ConfigFileScope
): ConfigFileRead<GlobalConfig | RepoConfig>;
export function validateConfigMapping(
  raw: Record<string, unknown>,
  configPath: string,
  scope: ConfigFileScope
): ConfigFileRead<GlobalConfig | RepoConfig> {
  const input = withoutEmptyBlocks(raw, configFileSchemas[scope]);
  const result = configFileSchemas[scope].safeParse(input);
  if (!result.success) {
    const first = result.error.issues[0]?.path[0];
    const top = typeof first === 'string' ? first : undefined;
    const detail = result.error.issues
      .filter(issue => issue.path[0] === first)
      .map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new InvalidConfigError(blockLabel(top), configPath, detail);
  }
  const config = result.data;

  if (scope === 'global') validateAssistantDefaults(config, configPath);
  else validateRepositoryAssistantDefaults(config, configPath);
  checkWorktree(config.worktree, configPath);

  const quotaWarning = config.workflows && deprecatedQuotaPolicyWarning(config.workflows);
  if (quotaWarning) {
    getLog().warn({ configPath, warning: quotaWarning }, 'config.workflows_quota_keys_deprecated');
  }

  const other = configFileSchemas[scope === 'global' ? 'repo' : 'global'];
  return { config, warnings: unreadKeys(configFileSchemas[scope], other, input, '') };
}

function checkWorktree(worktree: unknown, configPath: string): void {
  if (worktree === undefined) return;
  try {
    validateWorktreeConfig(worktree as Parameters<typeof validateWorktreeConfig>[0]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new InvalidConfigError('Invalid worktree config', configPath, detail, { cause: error });
  }
}

/** Unwrap optional, default and pipe wrappers down to the schema that holds the shape. */
function core(schema: z.ZodType): z.ZodType {
  let current = schema;
  for (;;) {
    const def = current._zod.def as { type: string; innerType?: z.ZodType; in?: z.ZodType };
    if (def.innerType) current = def.innerType;
    else if (def.type === 'pipe' && def.in) current = def.in;
    else return current;
  }
}

/** The shape of an object schema that drops unknown keys; strict and loose objects own theirs. */
function strippingShape(schema: z.ZodType | undefined): Record<string, z.ZodType> | undefined {
  if (!schema) return undefined;
  const def = core(schema)._zod.def as {
    type: string;
    shape?: Record<string, z.ZodType>;
    catchall?: unknown;
  };
  return def.type === 'object' && def.catchall === undefined ? def.shape : undefined;
}

/**
 * Keys in `value` that `schema` drops: unknown to both scopes, or known only to `other`.
 * Walks nested objects that drop unknown keys; records, arrays, strict and delegated
 * blocks are left to their owners.
 */
function unreadKeys(
  schema: z.ZodType,
  other: z.ZodType | undefined,
  value: unknown,
  prefix: string
): ConfigWarning[] {
  const shape = strippingShape(schema);
  if (!shape || !isConfigRecord(value)) return [];
  const otherShape = strippingShape(other);
  return Object.entries(value).flatMap(([key, entry]) => {
    const path = `${prefix}${key}`;
    const known = shape[key];
    if (!known) {
      // A block the other scope delegates to its owner (repository `worktree`) has no shape
      // here; a key under it is the other file's to read.
      const otherReads = otherShape ? otherShape[key] !== undefined : other !== undefined;
      return [{ key: path, kind: otherReads ? 'other-scope' : 'unknown' } as const];
    }
    return unreadKeys(known, otherShape?.[key], entry, `${path}.`);
  });
}

/**
 * Read and validate one config file. A missing file is `{}` with no warnings; an
 * unreadable file, invalid YAML, a non-map top level or a refused value throws, naming
 * the file.
 */
export async function readConfigFileAt(
  configPath: string,
  scope: 'global'
): Promise<ConfigFileRead<GlobalConfig> | undefined>;
export async function readConfigFileAt(
  configPath: string,
  scope: 'repo'
): Promise<ConfigFileRead<RepoConfig> | undefined>;
export async function readConfigFileAt(
  configPath: string,
  scope: ConfigFileScope
): Promise<ConfigFileRead<GlobalConfig | RepoConfig> | undefined>;
export async function readConfigFileAt(
  configPath: string,
  scope: ConfigFileScope
): Promise<ConfigFileRead<GlobalConfig | RepoConfig> | undefined> {
  let content: string;
  try {
    content = await readFile(configPath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return validateConfigMapping(parseConfigMapping(content, configPath, scope), configPath, scope);
}

/** `readConfigFileAt` for synchronous callers (CLI setup prompts). */
export function readConfigFileAtSync(
  configPath: string,
  scope: 'global'
): ConfigFileRead<GlobalConfig> | undefined;
export function readConfigFileAtSync(
  configPath: string,
  scope: 'repo'
): ConfigFileRead<RepoConfig> | undefined;
export function readConfigFileAtSync(
  configPath: string,
  scope: ConfigFileScope
): ConfigFileRead<GlobalConfig | RepoConfig> | undefined;
export function readConfigFileAtSync(
  configPath: string,
  scope: ConfigFileScope
): ConfigFileRead<GlobalConfig | RepoConfig> | undefined {
  let content: string;
  try {
    content = readFileSync(configPath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return validateConfigMapping(parseConfigMapping(content, configPath, scope), configPath, scope);
}

/**
 * The `forge:` block of the install config at `configPath`, read through the file schema,
 * for `hostForgeDiscovery`; `@archon/forge` validates the block itself. `{}` when the file
 * or the block is absent. Logs the file's warnings once per process, as the loader does.
 */
export async function readForgeBlock(configPath: string): Promise<unknown> {
  const read = await readConfigFileAt(configPath, 'global');
  if (read === undefined) return {};
  logConfigWarnings(configPath, 'global', read.warnings);
  // Only an absent block defaults; an explicit `forge:` with nothing under it reaches the
  // forge schema, which refuses it, so a placeholder never turns on default discovery.
  return read.config.forge === undefined ? {} : read.config.forge;
}

/** Describe a warning for an operator: the key path and why it does nothing. */
export function describeConfigWarning(warning: ConfigWarning, scope: ConfigFileScope): string {
  if (warning.kind === 'unknown') return `unknown key '${warning.key}' is ignored`;
  return scope === 'global'
    ? `'${warning.key}' is read only from a repository's .archon/config.yaml, not here`
    : `'${warning.key}' is read only from ~/.archon/config.yaml, not here`;
}

const loggedWarnings = new Set<string>();

/**
 * Log a file's warnings once per process for each file and key: the loaders run per run
 * and per discovery, and the same file would otherwise repeat them. `archon doctor`
 * reports every warning on every run through `readConfigFileAt`.
 */
export function logConfigWarnings(
  configPath: string,
  scope: ConfigFileScope,
  warnings: readonly ConfigWarning[]
): void {
  const fresh = warnings.filter(warning => {
    const id = `${configPath}\0${warning.key}`;
    if (loggedWarnings.has(id)) return false;
    loggedWarnings.add(id);
    return true;
  });
  if (fresh.length === 0) return;
  getLog().warn(
    {
      configPath,
      keys: fresh.map(warning => warning.key),
      details: fresh.map(warning => describeConfigWarning(warning, scope)),
    },
    'config.keys_ignored'
  );
}

/** Forget logged warnings (tests). */
export function clearLoggedConfigWarnings(): void {
  loggedWarnings.clear();
}

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('config');
  return cachedLog;
}

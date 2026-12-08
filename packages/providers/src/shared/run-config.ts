import { z } from 'zod';
import { normalizedConfigString, withConfigError } from '@archon/provider-contract';
import { createLogger } from '@archon/paths';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  cachedLog ??= createLogger('provider.config');
  return cachedLog;
}

export const configStringSchema = normalizedConfigString(
  withConfigError('expected a non-blank string', error => z.string().regex(/\S/, error)),
  'trim'
);

type ConfigPath = readonly PropertyKey[];

/** Deeper paths first, and higher array indices first, so a removal never shifts a later one. */
function compareRemovalOrder(a: ConfigPath, b: ConfigPath): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const [x, y] = [a[i], b[i]];
    if (x === y) continue;
    return typeof x === 'number' && typeof y === 'number' ? y - x : String(x) < String(y) ? -1 : 1;
  }
  return b.length - a.length;
}

function removeAt(root: unknown, path: ConfigPath): boolean {
  let parent = root;
  for (const key of path.slice(0, -1)) {
    if (parent === null || typeof parent !== 'object') return false;
    parent = (parent as Record<PropertyKey, unknown>)[key];
  }
  const last = path.at(-1);
  if (
    last === undefined ||
    parent === null ||
    typeof parent !== 'object' ||
    !Object.hasOwn(parent, last)
  )
    return false;
  if (Array.isArray(parent)) parent.splice(Number(last), 1);
  else delete (parent as Record<PropertyKey, unknown>)[last];
  return true;
}

/**
 * Lenient parse for the provider runtime: removes every value the schema
 * rejects (an unknown key, a field, one array element or record entry) and
 * parses what remains, so broken user config cannot block provider
 * registration or workflow discovery. Strict parsing at config load is where
 * the operator hears why a value is wrong; this only logs the dropped paths,
 * never their values.
 *
 * The schema's fields must all be optional: input that cannot be pruned into
 * a valid shape falls back to `schema.parse({})`.
 */
export function parseConfigLenient<T extends z.ZodType>(
  schema: T,
  raw: Record<string, unknown>,
  provider: string
): z.output<T> {
  const dropped: string[] = [];
  const parsed = pruneToSchema(schema, structuredClone(raw), dropped, issue =>
    issue.code === 'unrecognized_keys' ? unknownKeyPaths(issue) : [issue.path]
  );
  if (!parsed.success) dropped.push('<all>');
  const data = parsed.success ? parsed.data : schema.parse({});
  if (dropped.length > 0) {
    getLog().warn({ provider, fields: dropped }, 'provider.config_invalid_fields_dropped');
  }
  return data;
}

/**
 * `raw` without the keys `schema` refuses as unknown, as stored and not as parsed output.
 * The schema alone decides which keys exist: only its own `unrecognized_keys` refusals are
 * removed, so a key it reports another way (inside a union, say) stays and the caller's
 * parse refuses it, as does any other refusal.
 */
export function withoutUnknownKeys(schema: z.ZodType, raw: unknown): unknown {
  const value = structuredClone(raw);
  pruneToSchema(schema, value, [], issue =>
    issue.code === 'unrecognized_keys' ? unknownKeyPaths(issue) : []
  );
  return value;
}

function unknownKeyPaths(issue: z.core.$ZodIssueUnrecognizedKeys): ConfigPath[] {
  return issue.keys.map(key => [...issue.path, key]);
}

/**
 * Parses `value` with `schema`, removing in place the paths `removable` names for each
 * refusal, until it parses or no named path is left to remove.
 */
function pruneToSchema<T extends z.ZodType>(
  schema: T,
  value: unknown,
  dropped: string[],
  removable: (issue: z.core.$ZodIssue) => ConfigPath[]
): z.ZodSafeParseResult<z.output<T>> {
  for (;;) {
    const parsed = schema.safeParse(value);
    if (parsed.success) return parsed;
    const removed = parsed.error.issues
      .flatMap(removable)
      .sort(compareRemovalOrder)
      .filter(path => removeAt(value, path));
    dropped.push(...removed.map(path => path.map(String).join('.')));
    if (removed.length === 0) return parsed;
  }
}

import { locateYamlError, parseYaml } from './loader/yaml';
import { compileOutputSchema } from './structured-output';

/**
 * One named schema file as a usable schema, or the reason it is not one. Kept apart from
 * `pack-schemas.ts` so the bundle inventory, which runs when Archon starts, judges a
 * schema by the same rule discovery does without importing discovery.
 */
export type PackSchemaEntry =
  | { readonly schema: Record<string, unknown> }
  | { readonly error: string };

export function isMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** One schema file's text as a usable schema, or the reason it is not one, naming `path`. */
export function parsePackSchema(text: string, path: string): PackSchemaEntry {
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

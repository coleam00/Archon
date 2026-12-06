import { z } from 'zod';

export const CONFIG_STRING_NORMALIZATION_KEY = 'x-archon-normalize';
export const configStringNormalizationSchema = z.enum(['trim', 'slash-separated']);
type ConfigStringNormalization = z.infer<typeof configStringNormalizationSchema>;

export function normalizeConfigString(value: string, mode: ConfigStringNormalization): string {
  if (mode === 'trim') return value.trim();
  const slash = value.indexOf('/');
  return slash < 0
    ? value.trim()
    : `${value.slice(0, slash).trim()}/${value.slice(slash + 1).trim()}`;
}

// JSON Schema has no string transforms. This annotation carries the same operation
// as the Zod transform so process-backed configuration has identical canonical values.
export function normalizedConfigString(
  schema: z.ZodString,
  mode: ConfigStringNormalization
): z.ZodType<string, string> {
  return schema
    .transform(value => normalizeConfigString(value, mode))
    .meta({ [CONFIG_STRING_NORMALIZATION_KEY]: mode });
}

export function snapshotConfigSchema<P extends Record<string, z.ZodType>>(
  portable: P,
  local: Record<string, z.ZodType>
): z.ZodType<z.output<z.ZodObject<P>>> {
  const output = z.strictObject(portable);
  const fields = Object.fromEntries(
    Object.entries(local).map(([key, field]) => [key, field.meta({ writeOnly: true })])
  );
  return z
    .strictObject({ ...portable, ...fields })
    .transform(value =>
      output.parse(
        Object.fromEntries(Object.entries(value).filter(([key]) => Object.hasOwn(portable, key)))
      )
    );
}

/**
 * The annotation that carries a config field's authored error message into JSON Schema. Zod keeps
 * a message as a function, which JSON Schema cannot hold, so `configJsonSchema` writes it here and
 * the host reports it for any failure at that field. A plugin may also write the keyword by hand.
 */
export const CONFIG_ERROR_MESSAGE_KEY = 'x-archon-error';

type ZodErrorMap = (issue?: unknown) => unknown;

// Only a constant message travels: Zod stores a string message as a function of no arguments,
// while a function of the issue could depend on, and repeat, the refused value.
function constantMessage(error: unknown): string | undefined {
  if (typeof error !== 'function' || error.length !== 0) return undefined;
  const message = (error as ZodErrorMap)();
  return typeof message === 'string' ? message : undefined;
}

function authoredMessage(schema: z.core.$ZodType): string | undefined {
  const def = schema._zod.def;
  const checks = def.checks ?? [];
  return (
    constantMessage(def.error) ??
    checks.map(check => constantMessage(check._zod.def.error)).find(message => message)
  );
}

/**
 * A provider config schema as the JSON Schema its plugin descriptor carries, with each field's
 * authored error message kept under `CONFIG_ERROR_MESSAGE_KEY`.
 */
export function configJsonSchema(schema: z.ZodType): z.core.JSONSchema.BaseSchema {
  return z.toJSONSchema(schema, {
    io: 'input',
    override: ({ zodSchema, jsonSchema }) => {
      const message = authoredMessage(zodSchema);
      if (message !== undefined) jsonSchema[CONFIG_ERROR_MESSAGE_KEY] = message;
    },
  });
}

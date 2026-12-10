import { z } from 'zod';

export type LegacyPauseShape =
  | 'approval'
  | 'decisions'
  | 'on_reject'
  | 'capture_response'
  | 'interactive_loop';

export interface FieldDeprecation {
  readonly since: string;
  readonly kind: 'legacy_pause';
  readonly shape: LegacyPauseShape;
  readonly subject: (path: readonly string[]) => string;
  readonly replacement: string;
}

const deprecations = z.registry<FieldDeprecation>();

export function deprecatedField<S extends z.ZodType>(schema: S, metadata: FieldDeprecation): S {
  deprecations.add(schema, metadata);
  return schema;
}

export function fieldDeprecation(schema: z.core.$ZodType): FieldDeprecation {
  const metadata = deprecations.get(schema);
  if (metadata === undefined) throw new Error('Expected an accepted deprecated field');
  return metadata;
}

export interface DeprecatedField {
  readonly path: readonly string[];
  readonly schema: z.core.$ZodType;
  readonly metadata: FieldDeprecation;
  readonly replacement: string;
  readonly message: string;
}

export function deprecatedFields(
  schema: z.core.$ZodType,
  path: readonly string[] = []
): DeprecatedField[] {
  const fields: DeprecatedField[] = [];
  let current = schema;
  let found = false;
  while (true) {
    const metadata = deprecations.get(current);
    if (metadata !== undefined && !found) {
      fields.push({
        path,
        schema: current,
        metadata,
        replacement: metadata.replacement,
        message: `${metadata.subject(path)} ${metadata.replacement}`,
      });
      found = true;
    }
    if (!(current instanceof z.ZodOptional)) break;
    current = current.unwrap();
  }
  // Arrays (including loop_group.nodes), records and arbitrary JSON are not field owners.
  if (current instanceof z.ZodObject) {
    for (const [key, child] of Object.entries(current.shape)) {
      fields.push(...deprecatedFields(child, [...path, key]));
    }
  }
  return fields;
}

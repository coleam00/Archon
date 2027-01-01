import type { z } from 'zod';

/** The entries of `value` that read as `schema`; anything else is dropped. */
export function readEntries<T>(value: unknown, schema: z.ZodType<T>): T[] {
  return (Array.isArray(value) ? value : []).flatMap(entry => {
    const read = schema.safeParse(entry);
    return read.success ? [read.data] : [];
  });
}

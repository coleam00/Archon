import { expect, test } from 'bun:test';
import { z } from 'zod';
import { resultOutline } from './result-outline';

test('outlines a result by its fields and the names one level down', () => {
  const outline = (schema: z.ZodType): Record<string, string> =>
    Object.fromEntries(resultOutline(schema).map(({ field, holds }) => [field, holds]));
  expect(
    outline(
      z.object({
        id: z.string(),
        note: z.string().nullable().optional(),
        state: z.enum(['on', 'off']),
        byKey: z.record(z.string(), z.number()),
        any: z.unknown(),
        rows: z.array(z.object({ a: z.object({ deep: z.string() }), b: z.string().optional() })),
      })
    )
  ).toEqual({
    id: 'string',
    'note?': 'string | null',
    state: '"on" | "off"',
    byKey: 'map',
    any: 'any JSON value',
    rows: 'list of { a, b? }',
  });
  // Only some variants have `path` and, one level down, `size`.
  expect(
    outline(
      z.discriminatedUnion('done', [
        z.object({ done: z.literal(false), item: z.object({ id: z.string() }) }),
        z.object({
          done: z.literal(true),
          path: z.string(),
          item: z.object({ id: z.string(), size: z.number() }),
        }),
      ])
    )
  ).toEqual({ done: 'false | true', item: '{ id, ... }', 'path?': 'string' });
  expect(
    outline(z.intersection(z.object({ a: z.string() }), z.object({ b: z.number().optional() })))
  ).toEqual({ a: 'string', 'b?': 'number' });
  expect(() =>
    outline(z.object({ odd: z.record(z.string(), z.string()).and(z.string()) }))
  ).toThrow('intersects');
});

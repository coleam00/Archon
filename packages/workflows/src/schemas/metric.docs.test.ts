/** The metrics guide's record table and example records match the engine's record schema. */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { metricOutputSchema } from './metric';

const guide = readFileSync(
  join(import.meta.dir, '../../../docs-web/src/content/docs/guides/metrics.md'),
  'utf8'
).replaceAll('\r\n', '\n'); // `* text=auto` checks the guide out with CRLF on Windows

const schema = z
  .object({
    properties: z.object({
      metrics: z.object({
        items: z.object({
          oneOf: z.array(
            z.object({
              properties: z.record(z.string(), z.unknown()),
              required: z.array(z.string()),
            })
          ),
        }),
      }),
    }),
  })
  .parse(z.toJSONSchema(metricOutputSchema));
const kinds = schema.properties.metrics.items.oneOf;

test('the record table names every field of a record, and which are required', () => {
  const table = guide.split('## The record\n')[1]?.split('\n## ')[0] ?? '';
  const rows = [...table.matchAll(/^\| `([a-z_]+)` \| (.*) \|$/gm)].map(
    ([, field = '', meaning = '']) => ({ field, required: meaning.endsWith('Required') })
  );
  const fields = [...new Set(kinds.flatMap(kind => Object.keys(kind.properties)))].sort();
  expect(rows.map(row => row.field).sort()).toEqual(fields);
  for (const kind of kinds)
    expect(
      rows
        .filter(row => row.required)
        .map(row => row.field)
        .sort()
    ).toEqual([...kind.required].sort());
});

test('a record that fits the judge example is one the engine accepts', () => {
  const example = [...guide.matchAll(/```yaml\n([\s\S]*?)```/g)].map(([, block = '']) => block)[1];
  const fixed = [
    ...(example ?? '').matchAll(/^ +([a-z_]+): \{ type: string, enum: \[(.+)\] \}$/gm),
  ];
  const record = Object.fromEntries(fixed.map(([, field = '', value = '']) => [field, value]));
  metricOutputSchema.parse({ metrics: [{ ...record, value: 0.5 }] });
});

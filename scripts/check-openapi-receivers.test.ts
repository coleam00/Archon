import { describe, expect, test } from 'bun:test';
import { findImportedOpenapiReceivers } from './check-openapi-receivers';

describe('openapi receiver check', () => {
  test('flags .openapi() on a schema imported from a package, named, aliased or via a namespace', () => {
    const findings = findImportedOpenapiReceivers(
      'packages/server/src/routes/schemas/x.schemas.ts',
      [
        "import { a, b as engineB } from '@archon/workflows/schemas/a';",
        "import * as engine from '@archon/core';",
        "export const A = a.openapi('A');",
        "export const B = engineB.openapi('B', { description: 'b' });",
        "export const C = engine.c.openapi('C');",
      ].join('\n')
    );
    expect(findings.map(f => [f.line, f.receiver, f.from])).toEqual([
      [3, 'a', '@archon/workflows/schemas/a'],
      [4, 'engineB', '@archon/workflows/schemas/a'],
      [5, 'engine.c', '@archon/core'],
    ]);
  });

  test('allows schemas the module builds itself, from a package schema or from scratch', () => {
    const findings = findImportedOpenapiReceivers(
      'packages/server/src/routes/schemas/x.schemas.ts',
      [
        "import { z } from '@hono/zod-openapi';",
        "import { a } from '@archon/workflows/schemas/a';",
        "import { local } from './local';",
        "export const A = a.meta({ id: 'A' });",
        "export const B = a.extend({ x: z.string() }).openapi('B');",
        "export const C = z.array(a).optional().openapi({ description: 'c' });",
        "export const D = z.object({ y: z.number() }).openapi('D');",
        "export const E = local.openapi('E');",
      ].join('\n')
    );
    expect(findings).toEqual([]);
  });
});

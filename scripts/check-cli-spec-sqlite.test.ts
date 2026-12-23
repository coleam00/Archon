import { describe, expect, test } from 'bun:test';
import { ARCHON_DB_HELPER, checkSource } from './check-cli-spec-sqlite';

const SPEC = 'packages/cli/src/commands/example.integration.spec.ts';
const lines = (file: string, source: string): number[] =>
  checkSource(file, source).map(violation => violation.line);

describe('CLI integration test archon.db access', () => {
  test('refuses a value import of bun:sqlite in an integration spec', () => {
    expect(
      lines(SPEC, "import { join } from 'node:path';\nimport { Database } from 'bun:sqlite';\n")
    ).toEqual([2]);
    expect(lines(SPEC, "import { Database as Db } from 'bun:sqlite';")).toEqual([1]);
    expect(lines(SPEC, "import * as sqlite from 'bun:sqlite';")).toEqual([1]);
    expect(lines(SPEC, "import { type Statement, Database } from 'bun:sqlite';")).toEqual([1]);
  });

  test('refuses a dynamic import or require of bun:sqlite', () => {
    expect(lines(SPEC, "const { Database } = await import('bun:sqlite');")).toEqual([1]);
    expect(lines(SPEC, "const sqlite = require('bun:sqlite');")).toEqual([1]);
  });

  test('allows a type-only import', () => {
    expect(lines(SPEC, "import type { Database } from 'bun:sqlite';")).toEqual([]);
    expect(lines(SPEC, "import { type Database } from 'bun:sqlite';")).toEqual([]);
  });

  test('holds integration tests and test support, and exempts only the helper', () => {
    const raw = "import { Database } from 'bun:sqlite';";
    expect(lines('packages/cli/src/commands/x.integration.test.ts', raw)).toEqual([1]);
    expect(lines('packages/cli/src/test-support/fixture.ts', raw)).toEqual([1]);
    expect(lines(ARCHON_DB_HELPER, raw)).toEqual([]);
    expect(lines('packages/cli/src/cli.test.ts', raw)).toEqual([]);
    expect(lines('packages/core/src/db/x.integration.test.ts', raw)).toEqual([]);
  });
});

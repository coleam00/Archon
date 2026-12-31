import { expect, test } from 'bun:test';
import { isTestSource } from './source-files';

test('test code is not engine code', () => {
  for (const file of [
    'packages/x/src/a.test.ts',
    'packages/x/src/a.test.tsx',
    'packages/x/src/a.spec.ts',
    'packages/x/src/a.conformance.ts',
    'packages/x/src/a.type-test.ts',
    'packages/x/src/test-utils.ts',
    'packages/x/src/test-harness.ts',
    'packages/x/src/test/harness.ts',
    'packages/x/src/test-support/fixture.ts',
    'packages/x/src/workflows/test-fixtures/author.ts',
  ])
    expect(isTestSource(file), file).toBe(true);
  expect(isTestSource('packages/x/src/latest.ts')).toBe(false);
});

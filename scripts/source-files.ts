import { resolve } from 'node:path';

/**
 * Tests, conformance suites, type tests, fixtures and test helpers: they exercise the engine,
 * they are not part of it. The repository checks that read engine source leave them out.
 */
export function isTestSource(file: string): boolean {
  return (
    /\.(?:test|spec|conformance|type-test|fixture)\.tsx?$/.test(file) ||
    /(?:^|\/)(?:test-utils|test-harness)\.ts$/.test(file) ||
    /\/(?:test|test-support|test-fixtures|__tests__|fixtures)\//.test(file)
  );
}

/**
 * Every non-test TypeScript source under `directory` (repository-relative, ending in `/`), as
 * sorted repository-relative paths with `/` separators.
 */
export function sourceFiles(root: string, directory: string): string[] {
  return [...new Bun.Glob('**/*.{ts,tsx}').scanSync({ cwd: resolve(root, directory) })]
    .map(file => `${directory}${file.replaceAll('\\', '/')}`)
    .filter(file => !file.endsWith('.d.ts') && !isTestSource(file))
    .sort();
}

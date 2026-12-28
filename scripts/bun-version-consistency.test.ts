import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/**
 * Every declaration of the Bun runtime version in the repository must agree.
 * This includes every workflow file's BUN_VERSION env var, package.json
 * engines.bun, and both Dockerfiles. A hand-synced pair between any
 * of these is a present defect — this test is the mechanism that catches drift.
 */
describe('Bun version consistency', () => {
  const root = resolve(import.meta.dir, '..');
  const workflowDir = resolve(root, '.github/workflows');

  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
    engines?: { bun?: string };
  };
  const expected = pkg.engines?.bun;
  if (!expected) throw new Error('package.json engines.bun is missing');

  test('every workflow that declares BUN_VERSION agrees with package.json engines.bun', () => {
    const yamlFiles = readdirSync(workflowDir).filter(f => f.endsWith('.yml'));

    const declarations: { file: string; version: string }[] = [];
    for (const file of yamlFiles) {
      const content = readFileSync(resolve(workflowDir, file), 'utf8');
      // Accept both quoted and unquoted env values.
      const match = content.match(/^\s*BUN_VERSION:\s*['"]?([^'"\s]+)['"]?\s*$/m);
      if (!match) continue;
      declarations.push({ file, version: match[1] });
    }

    // At least one workflow must declare the version (if none do, no workflow
    // uses Bun — unlikely but the test should be loud about it).
    expect(declarations.length).toBeGreaterThan(0);

    const mismatches = declarations
      .filter(d => d.version !== expected)
      .map(d => `${d.file}: BUN_VERSION=${d.version} (expected ${expected})`);

    expect(mismatches).toEqual([]);
  });

  test.each(['Dockerfile', 'packages/isolation/docker/runner.Dockerfile'])(
    '%s Bun version agrees with package.json engines.bun',
    file => {
      const dockerfile = readFileSync(resolve(root, file), 'utf8');

      // Extract the ARG BUN_VERSION default value and the FROM references
      const argMatches = [...dockerfile.matchAll(/^ARG BUN_VERSION=(\S+)/gm)];
      expect(argMatches.length).toBeGreaterThan(0);
      for (const match of argMatches) expect(match[1]).toBe(expected);

      // Every FROM oven/bun:... must use the ARG, not a literal version
      const fromLines = [...dockerfile.matchAll(/^FROM oven\/bun:(\S+)/gm)];

      for (const match of fromLines) {
        const imageTag = match[1];
        // The image tag must either reference the ARG or match the expected version
        if (imageTag === '${BUN_VERSION}-slim') continue;
        expect(imageTag).toBe(`${expected}-slim`);
      }
    }
  );

  test('the installed Bun type packages agree with package.json engines.bun', () => {
    // The lockfile's resolved state, not the declared ranges: a range that allows
    // the wrong version installs it and fails here (#6830 was exactly that drift —
    // CI ran Bun 1.4.5 while the locked types said 1.3.10, with no failing check).
    // Resolve each manifest the way Bun and TypeScript do, never by a guessed
    // node_modules path: under Bun's isolated linker the bun-types @types/bun loads
    // sits beside it in node_modules/.bun, not under the wrapper or the root.
    const resolveManifest = (pkgName: string, from: string): string => {
      try {
        return Bun.resolveSync(`${pkgName}/package.json`, from);
      } catch (error) {
        throw new Error(
          `${pkgName} does not resolve from ${from}; run bun install first (${(error as Error).message})`
        );
      }
    };
    const readVersion = (manifest: string): string =>
      (JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string }).version ?? '';

    const typesBunManifest = resolveManifest('@types/bun', root);
    const bunTypes = readVersion(resolveManifest('bun-types', root));
    const typesBun = readVersion(typesBunManifest);
    const bunTypesForTypesBun = readVersion(
      resolveManifest('bun-types', dirname(typesBunManifest))
    );

    const mismatches = [
      ['bun-types', bunTypes],
      ["@types/bun's bun-types", bunTypesForTypesBun],
      ['@types/bun', typesBun],
    ]
      .filter(([, version]) => version !== expected)
      .map(([name, version]) => `${name} resolves to ${version} (expected ${expected})`);

    expect(mismatches).toEqual([]);
  });
});

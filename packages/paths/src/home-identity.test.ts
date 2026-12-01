import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { archonHomeIdentity } from './home-identity';
import { removeTempTree } from './test-utils';

describe('archonHomeIdentity', () => {
  test('is one value for a home, its trailing-slash spelling and a link to it', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-home-identity-')));
    try {
      const home = join(root, 'home');
      const link = join(root, 'home-link');
      await mkdir(home);
      await symlink(home, link, 'junction');
      expect([`${home}${sep}`, link].map(spelling => archonHomeIdentity(spelling))).toEqual([
        archonHomeIdentity(home),
        archonHomeIdentity(home),
      ]);
      // A home that does not exist yet is its resolved path, the same on every call.
      const missing = join(root, 'missing', '..', 'not-yet');
      expect(archonHomeIdentity(missing)).toBe(resolve(missing));
      expect(archonHomeIdentity(missing)).toBe(archonHomeIdentity(missing));
    } finally {
      await removeTempTree(root);
    }
  });
});

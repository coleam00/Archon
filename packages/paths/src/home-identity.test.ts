import { describe, expect, test } from 'bun:test';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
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
      expect([home, `${home}${sep}`, link].map(spelling => archonHomeIdentity(spelling))).toEqual([
        home,
        home,
        home,
      ]);
    } finally {
      await removeTempTree(root);
    }
  });

  test('a home that does not exist yet keeps its identity once it is created', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-home-identity-')));
    try {
      await mkdir(join(root, 'actual'));
      await symlink(join(root, 'actual'), join(root, 'alias'), 'junction');
      const before = archonHomeIdentity(join(root, 'alias', 'fresh'));
      expect(before).toBe(join(root, 'actual', 'fresh'));
      await mkdir(join(root, 'actual', 'fresh'));
      expect(archonHomeIdentity(join(root, 'alias', 'fresh'))).toBe(before);
    } finally {
      await removeTempTree(root);
    }
  });

  test('a link followed by `..` is folded as text, as every join under the home is', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-home-identity-')));
    try {
      await mkdir(join(root, 'actual', 'nested'), { recursive: true });
      await mkdir(join(root, 'home'));
      await symlink(join(root, 'actual', 'nested'), join(root, 'alias'), 'junction');
      // The install joins `schedules`, its database and its logs onto the home as text, which
      // drops `alias/..`; the identity must name the directory those paths reach.
      expect(archonHomeIdentity(`${join(root, 'alias')}${sep}..${sep}home`)).toBe(
        join(root, 'home')
      );
    } finally {
      await removeTempTree(root);
    }
  });

  test('a relative home that does not exist is absolute', () => {
    const name = `archon-home-identity-missing-${String(process.pid)}`;
    expect(archonHomeIdentity(name)).toBe(join(realpathSync.native(process.cwd()), name));
  });
});

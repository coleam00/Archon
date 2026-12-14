import { expect, test } from 'bun:test';
import { join, resolve } from 'node:path';
import { getPluginsPath } from '@archon/paths';
import { discoverPlugins } from './discovery';
import { checkForgeAccess } from './dispatch';
import { discoveryOnce, ForgeConfigError, hostForgeDiscovery } from './host-plugins';

// Resolved like getArchonHome resolves it, so the expectations hold on Windows too.
const HOME = resolve('/trusted', 'home');
const env = { ARCHON_HOME: HOME };

test("reads the forge block from the trusted home's config and plugins from the same home", async () => {
  const read: string[] = [];
  const discovery = await hostForgeDiscovery(env, {
    readConfig: async path => {
      read.push(path);
      return { scanPath: false };
    },
    sourcePlugins: [],
  });
  expect(read).toEqual([join(HOME, 'config.yaml')]);
  expect(discovery.pluginsDir).toBe(getPluginsPath(HOME));
  expect(discovery.config).toMatchObject({ scanPath: false });
});

test.each([
  ['a field of the wrong type', { scanPath: 'no' }, 'forge.scanPath'],
  [
    'a relative plugin command',
    { hosts: { 'forge.example': { plugin: 'x', command: 'bin/x' } } },
    'forge.hosts.forge.example.command',
  ],
  [
    'a host key with a path',
    { hosts: { 'forge.example/git': 'x' } },
    'forge.hosts.forge.example/git',
  ],
  ['an explicit empty block', null, 'forge'],
])('refuses %s, naming the file and key path', async (_case, block, key) => {
  const error = await hostForgeDiscovery(env, {
    readConfig: async () => block,
    sourcePlugins: [],
  }).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ForgeConfigError);
  expect((error as Error).message).toContain(join(HOME, 'config.yaml'));
  expect((error as Error).message).toContain(`${key}: `);
});

test.each([
  ['the key alone', 'https://me:s3cret@forge.example/a/b', 'x'],
  ['a key after a space', ' https://me:s3cret@forge.example/a/b', 'x'],
  ['a password with reserved characters', 'https://me:p/?#\\@s3cret@forge.example/a/b', 'x'],
  ['a login without a scheme', 's3cret@forge.example/a/b', 'x'],
  ['a token in the query', 'https://forge.example/a/b?token=s3cret', 'x'],
  ['a query with an @', 'https://x.example/?user=me@forge.example/a/b&token=s3cret', 'x'],
  [
    'another mistake in its entry',
    'https://me:s3cret@forge.example/a/b',
    { plugin: 'x', args: ['a'] },
  ],
])('never repeats the token of a clone URL used as a host key: %s', async (_case, key, entry) => {
  const error = await hostForgeDiscovery(env, {
    readConfig: async () => ({ hosts: { [key]: entry } }),
    sourcePlugins: [],
  }).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ForgeConfigError);
  expect((error as Error).message).toMatch(/forge\.hosts\.\S*\*{3}/);
  expect((error as Error).message).not.toContain('s3cret');
});

test('names a host key with a path beside a mistake in another entry', async () => {
  const error = await hostForgeDiscovery(env, {
    readConfig: async () => ({ hosts: { 'forge.example/git': 'x', 'other.example': false } }),
    sourcePlugins: [],
  }).catch((caught: unknown) => caught);
  expect((error as Error).message).toContain('forge.hosts.forge.example/git: ');
  expect((error as Error).message).toContain('forge.hosts.other.example: ');
});

test('a config passed in directly is refused the same way, in discovery and in the access check', async () => {
  const config = { scanPath: false, hosts: { 'https://me:s3cret@forge.example/a/b': 'x' } };
  const error = await discoverPlugins({ config }).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ForgeConfigError);
  expect((error as Error).message).toContain('forge.example/a/b');
  expect((error as Error).message).not.toContain('s3cret');
  expect(await checkForgeAccess({ host: 'forge.example', operations: [] }, { config })).toEqual({
    ok: false,
    error: { kind: 'process_failed', message: (error as Error).message },
  });
});

test('discoveryOnce runs again after a failure and keeps a success', async () => {
  let starts = 0;
  const once = discoveryOnce(async () => {
    starts += 1;
    if (starts === 1) throw new Error('bad config');
    return starts;
  });
  await expect(once()).rejects.toThrow('bad config');
  expect(await once()).toBe(2);
  expect(await once()).toBe(2);
  expect(starts).toBe(2);
});

test('discoveryOnce shares one start between concurrent callers', async () => {
  let starts = 0;
  const once = discoveryOnce(async () => ++starts);
  expect(await Promise.all([once(), once()])).toEqual([1, 1]);
  expect(starts).toBe(1);
});

test('discoveryOnce runs again after a success that keep refuses', async () => {
  let starts = 0;
  const once = discoveryOnce(
    async () => ++starts,
    found => found > 1
  );
  expect(await once()).toBe(1);
  expect(await once()).toBe(2);
  expect(await once()).toBe(2);
  expect(starts).toBe(2);
});

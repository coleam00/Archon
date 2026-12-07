import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { getPluginsPath } from '@archon/paths';
import { ForgeConfigError, hostForgeDiscovery } from './host-plugins';

const env = { ARCHON_HOME: join('/trusted', 'home') };

test("reads the forge block from the trusted home's config and plugins from the same home", async () => {
  const read: string[] = [];
  const discovery = await hostForgeDiscovery(env, {
    readConfig: async path => {
      read.push(path);
      return { scanPath: false };
    },
    sourcePlugins: [],
  });
  expect(read).toEqual([join('/trusted', 'home', 'config.yaml')]);
  expect(discovery.pluginsDir).toBe(getPluginsPath(join('/trusted', 'home')));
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
  expect((error as Error).message).toContain(join('/trusted', 'home', 'config.yaml'));
  expect((error as Error).message).toContain(`${key}: `);
});

test.each([
  ['the key alone', 'https://me:s3cret@forge.example/a/b', 'x'],
  ['a key after a space', ' https://me:s3cret@forge.example/a/b', 'x'],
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
  expect((error as Error).message).toContain('forge.hosts.https://forge.example/a/b');
  expect((error as Error).message).not.toContain('s3cret');
});

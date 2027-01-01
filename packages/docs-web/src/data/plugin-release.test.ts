import { expect, test } from 'bun:test';
import { pluginManifestSchema } from '@archon/plugin-manifest';
import { publishedState, refusedToday } from './plugin-release';

const DOWNLOAD = 'https://github.com/acme/tools/releases/download/v1';
const manifest = pluginManifestSchema.parse({
  schemaVersion: 1,
  kind: 'forge',
  name: 'forge-x',
  description: 'x',
  executable: 'archon-forge-x',
});
const release = (tag_name: string, ...names: string[]) => ({
  tag_name,
  assets: names.map(name => ({ name, browser_download_url: `${DOWNLOAD}/${name}` })),
});

const RAW = 'https://raw.githubusercontent.com/acme/tools/refs/tags/v1/x%20y/archon-plugin.json';

/** The state of `manifest` against a latest release and the file at its tag, null for none. */
function state(
  latest: unknown,
  {
    released = JSON.stringify(manifest),
    checksums,
  }: { released?: string | null; checksums?: string } = {}
) {
  return publishedState(manifest, {
    repo: 'acme/tools',
    manifestPath: 'x y/archon-plugin.json',
    archonVersion: '0.21.0',
    github: async path => {
      expect(path).toBe('/repos/acme/tools/releases/latest');
      return latest;
    },
    download: async url => {
      if (url === RAW) return released ?? undefined;
      expect(url).toBe(`${DOWNLOAD}/checksums.txt`);
      return checksums;
    },
  });
}

const linux = 'archon-forge-x-linux-x64';

test('an executable plugin lists the platforms of its latest release', async () => {
  const checksums = `${'a'.repeat(64)}  ${linux}\n`;
  // The macOS file has no checksum, so an install there is refused.
  const latest = release('v1', linux, 'archon-forge-x-darwin-arm64', 'checksums.txt');
  expect(await state(latest, { checksums })).toEqual({ problems: [], platforms: ['linux-x64'] });
});

test.each([
  ['no release', null, {}, 'has no release'],
  ['a monorepo tag', release('x/v1', linux), {}, 'which Archon cannot install from'],
  ["another package's release", release('v1', 'other-linux-x64'), {}, 'no archon-forge-x-<os>'],
  ['no checksums', release('v1', linux), {}, 'has no checksums.txt'],
  ['checksums deleted meanwhile', release('v1', linux, 'checksums.txt'), {}, 'has no checksums.txt'],
  ['no manifest at the tag', release('v1', linux), { released: null }, 'has no x y/archon-plugin'],
  ['a bad manifest at the tag', release('v1', linux), { released: '{"kind":"forge"}' }, 'is invalid'],
  [
    'a file that is not JSON at the tag',
    release('v1', linux),
    { released: '{' },
    'does not read',
  ],
])('%s is a reason it cannot be installed', async (_case, latest, options, reason) => {
  const published = await state(latest, options);
  expect(published.platforms).toEqual([]);
  expect(published.problems.join()).toContain(reason);
  expect(refusedToday(published)).toEqual(published.problems);
});

test('the Archon range that counts is the one at the release tag', async () => {
  const released = JSON.stringify({ ...manifest, compatibility: { archon: '<0.21.0' } });
  const checksums = `${'a'.repeat(64)}  ${linux}\n`;
  const published = await state(release('v1', linux, 'checksums.txt'), { released, checksums });
  // An older Archon can install it, so this is no problem of the plugin's.
  expect(published.problems).toEqual([]);
  expect(refusedToday(published)).toEqual([
    'It accepts Archon <0.21.0, and the latest release is 0.21.0',
  ]);
});

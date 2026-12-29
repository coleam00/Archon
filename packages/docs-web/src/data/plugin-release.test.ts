import { expect, test } from 'bun:test';
import { pluginManifestSchema } from '@archon/plugin-manifest';
import { publishedState } from './plugin-release';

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

/** The state of `manifest` against a latest release and the manifest at its tag. */
function state(
  latest: unknown,
  { released = manifest, checksums = '' }: { released?: unknown; checksums?: string } = {}
) {
  return publishedState(manifest, {
    repo: 'acme/tools',
    manifestPath: 'x y/archon-plugin.json',
    archonVersion: '0.21.0',
    github: async path => {
      if (path === '/repos/acme/tools/releases/latest') return latest;
      expect(path).toBe('/repos/acme/tools/contents/x%20y/archon-plugin.json?ref=v1');
      return (
        released && {
          encoding: 'base64',
          content: (Buffer.isBuffer(released)
            ? released
            : Buffer.from(JSON.stringify(released))
          ).toString('base64'),
        }
      );
    },
    download: async url => {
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
  ['no manifest at the tag', release('v1', linux), { released: null }, 'has no x y/archon-plugin'],
  ['a bad manifest at the tag', release('v1', linux), { released: { kind: 'forge' } }, 'is invalid'],
  [
    'a file that is not JSON at the tag',
    release('v1', linux),
    { released: Buffer.from('{') },
    'does not read',
  ],
])('%s is a reason it cannot be installed', async (_case, latest, options, reason) => {
  const { problems, platforms } = await state(latest, options);
  expect(platforms).toEqual([]);
  expect(problems.join()).toContain(reason);
});

test('the Archon range that counts is the one at the release tag', async () => {
  const released = { ...manifest, compatibility: { archon: '<0.21.0' } };
  const checksums = `${'a'.repeat(64)}  ${linux}\n`;
  const { problems } = await state(release('v1', linux, 'checksums.txt'), { released, checksums });
  expect(problems).toEqual(['It accepts Archon <0.21.0, and the latest release is 0.21.0']);
});

test('an unexpected answer from GitHub fails, and is not the plugin\'s fault', async () => {
  const answer = publishedState(manifest, {
    repo: 'acme/tools',
    manifestPath: 'archon-plugin.json',
    archonVersion: '0.21.0',
    github: async path =>
      path.endsWith('/latest') ? release('v1', linux) : { encoding: 'none', content: '' },
    download: async () => '',
  });
  await expect(answer).rejects.toThrow('encoding');
});

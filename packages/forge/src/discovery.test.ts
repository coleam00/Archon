import { afterAll, beforeAll, expect, test as bunTest } from 'bun:test';
import { link, mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { removeTempTree, skipCompiledBinaryTests } from '@archon/paths/test-utils';
import { discoverPlugins, executableName, type ScannedEntry } from './discovery';
import { compileDiscoveryPlugin } from './fixtures/compile-discovery-plugin';
import { dispatchForge } from './dispatch';
import { runForgeReadConformance } from './outbound-conformance';

const exe = process.platform === 'win32' ? '.exe' : '';
let buildRoot: string;
let compiledFixture: string;
// Every test here uses the compiled fixture. Bun still runs file-level hooks when every
// test is skipped, so the hooks check this too.
const skipCompiled = skipCompiledBinaryTests();
const test = bunTest.skipIf(skipCompiled);

// One compile for the file; installing the binary under a name is a hard link. This suite
// starts alongside every other package's suite, and on windows-latest the hook plus the first
// test took 6-13 s while the compile alone twice ran past the 20 s floor, so the hook gets a
// compile-sized budget rather than the floor.
beforeAll(async () => {
  if (skipCompiled) return;
  buildRoot = await mkdtemp(join(tmpdir(), 'forge-fixture-build-'));
  compiledFixture = compileDiscoveryPlugin(buildRoot);
}, 60_000);

afterAll(async () => {
  if (skipCompiled) return;
  await removeTempTree(buildRoot);
});

test('opportunistic discovery failures do not disable a healthy plugin or hide selected failures', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-discovery-'));
  try {
    const fixtureDir = async (name: string): Promise<string> => {
      const dir = join(root, name);
      await mkdir(dir);
      await link(compiledFixture, join(dir, `archon-forge-${name}${exe}`));
      return dir;
    };
    const dirs = [];
    for (const name of ['good', 'invalid', 'failed', 'incompatible', 'mismatch']) {
      dirs.push(await fixtureDir(name));
    }
    // One timeout budget covers every candidate in a discoverPlugins() call, so the
    // hung fixture gets its own short-budget call; the others keep the default
    // budget and cannot be misread as timed out on a loaded machine.
    const hung = await discoverPlugins({
      config: { pluginDirs: [await fixtureDir('timeout')], scanPath: false },
      timeoutMs: 500,
    });
    expect(hung.plugins).toHaveLength(0);
    expect(hung.unavailable.map(error => error.message)).toEqual([
      'plugin-dir:timeout: metadata handshake failed',
    ]);
    const config = { pluginDirs: dirs, scanPath: false };
    const found = await discoverPlugins({ config });
    expect(found.byHost.has('good.example')).toBe(true);
    expect(found.unavailable).toHaveLength(4);
    expect(found.plugins).toHaveLength(1);
    expect(found.plugins[0].source).toBe('plugin-dir:good');
    const selected = await dispatchForge(
      { operationId: 'valid', op: 'resolve', remote: 'https://good.example/a/b' },
      { discovery: found }
    );
    expect(selected.response.ok).toBe(true);
    const unknown = await dispatchForge(
      { operationId: 'unresolved', op: 'resolve', remote: 'https://unknown.example/a/b' },
      { discovery: found }
    );
    expect(unknown.response).toMatchObject({ ok: false, error: { kind: 'process_failed' } });
    await expect(
      discoverPlugins({
        config: { ...config, hosts: { 'selected.example': 'invalid' } },
      })
    ).rejects.toThrow('metadata is not JSON');
    await expect(
      discoverPlugins({
        config: {
          plugins: [
            {
              plugin: 'invalid',
              command: join(dirs[1], `archon-forge-invalid${exe}`),
            },
          ],
          scanPath: false,
        },
      })
    ).rejects.toThrow('metadata is not JSON');
    // The default directory plus a duplicate configured entry used to shift source labels.
    const home = join(root, 'home');
    await mkdir(join(home, 'plugins'), { recursive: true });
    const labeled = await discoverPlugins({
      config: { pluginDirs: [join(home, 'plugins'), dirs[0]], scanPath: false },
      env: { ...process.env, ARCHON_HOME: home },
    });
    expect(labeled.plugins[0].source).toBe('plugin-dir:good');
    if (process.platform !== 'win32') {
      const broken = join(root, 'broken');
      await mkdir(broken);
      await symlink(join(root, 'missing'), join(broken, 'archon-forge-missing'));
      const linked = await discoverPlugins({
        config: { pluginDirs: [dirs[0], broken], scanPath: false },
      });
      expect(linked.byHost.has('good.example')).toBe(true);
      expect(linked.unavailable.map(error => error.message)).toEqual([
        'plugin-dir:missing: metadata handshake failed',
      ]);
      const unresolved = await dispatchForge(
        { operationId: 'broken-link', op: 'resolve', remote: 'https://unknown.example/a/b' },
        { discovery: linked }
      );
      expect(unresolved.response).toMatchObject({
        ok: false,
        error: {
          kind: 'process_failed',
          message: expect.stringContaining('plugin-dir:missing: metadata handshake failed'),
        },
      });
    }
  } finally {
    await removeTempTree(root);
  }
}, 60_000);

test('discovers and runs an independently installed executable outside the source tree', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-external-'));
  try {
    const plugins = join(root, 'plugins');
    await mkdir(plugins);
    const executable = join(plugins, `archon-forge-external-fixture${exe}`);
    await link(compiledFixture, executable);
    const env = {
      ...process.env,
      EXTERNAL_FORGE_TOKEN: 'fixture-credential',
      UNRELATED_SECRET: 'must-not-be-inherited',
    };
    const discovery = await discoverPlugins({
      config: { pluginDirs: [plugins], scanPath: false },
      env,
    });
    expect(discovery.plugins.map(plugin => plugin.command)).toEqual([executable]);
    const request = {
      operationId: 'external-observation',
      op: 'checks.state' as const,
      ref: { repo: { host: 'fixture.invalid', path: 'group/project' }, number: 42 },
    };
    const missing = await dispatchForge(request, { discovery, env: {} });
    expect(missing.response).toMatchObject({ ok: false, error: { kind: 'no_credential' } });
    const failures = await runForgeReadConformance(
      async input => (await dispatchForge(input, { discovery, env })).response,
      [
        {
          name: 'externally installed producer',
          request,
          expected: {
            revision: 'fixture-revision',
            state: 'green',
            units: [{ kind: 'commit_status', id: 'external-1' }],
          },
        },
      ]
    );
    expect(failures).toEqual([]);
  } finally {
    await removeTempTree(root);
  }
});

test('a file on PATH contributes no plugins and never fails discovery', async () => {
  // A PATH entry that is a regular file, such as a binary exported into PATH in place of
  // its directory, is skipped: one such entry must not fail every forge operation.
  const root = await mkdtemp(join(tmpdir(), 'forge-discovery-file-'));
  try {
    const healthy = join(root, 'healthy');
    await mkdir(healthy);
    await link(compiledFixture, join(healthy, `archon-forge-healthy${exe}`));
    const pathEntry = join(root, 'not-a-dir');
    await writeFile(pathEntry, '#!/bin/sh\nexit 0\n');
    const discovery = await discoverPlugins({
      config: { pluginDirs: [healthy], scanPath: true },
      env: { PATH: [pathEntry, healthy].join(delimiter) },
    });
    expect(discovery.byHost.has('healthy.example')).toBe(true);
  } finally {
    await removeTempTree(root);
  }
});

test('a configured plugin directory that cannot be read fails discovery and names it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-discovery-file-'));
  try {
    const notADirectory = join(root, 'not-a-dir');
    await writeFile(notADirectory, '');
    await expect(
      discoverPlugins({ config: { pluginDirs: [notADirectory], scanPath: false }, env: {} })
    ).rejects.toThrow(notADirectory);
  } finally {
    await removeTempTree(root);
  }
});

bunTest('an executable name installs the plugin it names, or is skipped and says why', () => {
  const kelvin = '\u212A'; // KELVIN SIGN: Unicode lowercasing turns it into ASCII `k`.
  const plugin = (name: string): ScannedEntry => ({ kind: 'plugin', name });
  // The name rule's own words, from `pluginNameSchema`.
  const badName = (name: string): ScannedEntry => ({
    kind: 'skipped',
    reason: `'${name}' is not a plugin name: lowercase words joined by "-"`,
  });
  const noExe: ScannedEntry = {
    kind: 'skipped',
    reason: 'a plugin on Windows is an executable ending in .exe',
  };
  const cases: [string, NodeJS.Platform, ScannedEntry][] = [
    ['archon-forge-github', 'linux', plugin('github')],
    ['archon-forge-GitHub', 'linux', plugin('github')],
    ['archon-forge-x.exe', 'linux', plugin('x')],
    ['archon-forge-GitHub.EXE', 'win32', plugin('github')],
    ['archon-forge-github', 'win32', noExe],
    [`archon-forge-${kelvin}`, 'linux', badName(kelvin)],
    [`archon-forge-${kelvin}.exe`, 'win32', badName(kelvin)],
    ['archon-forge-bad_name', 'linux', badName('bad_name')],
    ['archon-forge-gl-', 'linux', badName('gl-')],
    ['archon-forge-a--b.exe', 'win32', badName('a--b')],
    ['archon-forge-.exe', 'linux', badName('')],
    ['forge-github', 'linux', { kind: 'other' }],
  ];
  for (const [entry, platform, scanned] of cases)
    expect([entry, platform, executableName(entry, platform)]).toEqual([entry, platform, scanned]);
});

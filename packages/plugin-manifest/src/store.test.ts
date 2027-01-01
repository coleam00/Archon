// @archon-test-windows
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BUNDLED_IS_BINARY } from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { providerCapabilitiesSchema, MAINTAINED_PROVIDER_IDS } from '@archon/provider-contract';
import { PROVIDER_PLUGIN_PROTOCOL } from '@archon/provider-contract/plugin/wire';
import { maintainedProviderPluginId, pluginReceiptSchema, type PluginReceipt } from './index';
import { readReceipts, receiptPath, scanReceipts } from './store';

const tempRoot = trackTempRoots();

async function writeReceipt(pluginsDir: string, id: string, contents: string): Promise<string> {
  const file = receiptPath(pluginsDir, id);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, contents);
  return file;
}

const forgeReceipt = (id: string): PluginReceipt => ({
  schemaVersion: 1,
  id,
  manifest: {
    schemaVersion: 1,
    kind: 'forge',
    name: 'forge-acme',
    description: 'x',
    executable: 'archon-forge-acme',
  },
  tag: 'v1.0.0',
  commit: 'a'.repeat(40),
  installedAt: new Date(0).toISOString(),
  files: [{ path: 'archon-forge-acme', sha256: 'b'.repeat(64) }],
});

const packReceipt = (id: string): PluginReceipt => ({
  schemaVersion: 1,
  id,
  manifest: {
    schemaVersion: 1,
    kind: 'workflow-pack',
    name: 'review-kit',
    description: 'x',
    entrypoints: { review: 'review/review.yaml' },
  },
  commit: 'a'.repeat(40),
  installedAt: new Date(0).toISOString(),
});

describe('scanReceipts', () => {
  test('returns valid receipts beside the broken ones; readReceipts throws the first', async () => {
    const pluginsDir = tempRoot(await mkdtemp(join(tmpdir(), 'plugin-store-')));
    const valid: PluginReceipt = {
      schemaVersion: 1,
      id: 'acme/other',
      manifest: {
        schemaVersion: 1,
        kind: 'forge',
        name: 'forge-other',
        description: 'x',
        executable: 'archon-forge-other',
      },
      tag: 'v1.0.0',
      commit: 'a'.repeat(40),
      installedAt: new Date().toISOString(),
      files: [{ path: 'archon-forge-other', sha256: 'b'.repeat(64) }],
    };
    await writeReceipt(pluginsDir, 'acme/other', JSON.stringify(valid));
    const badJson = await writeReceipt(pluginsDir, 'acme/broken', '{not json');
    const badShape = await writeReceipt(pluginsDir, 'acme/invalid/plugins/x', '{"id":1}');

    const { receipts, broken } = await scanReceipts(pluginsDir);
    expect(receipts).toEqual([valid]);
    expect(broken).toEqual([
      { id: 'acme/broken', file: badJson, message: `Invalid JSON in plugin receipt ${badJson}` },
      {
        id: 'acme/invalid/plugins/x',
        file: badShape,
        message: expect.stringContaining(`Invalid plugin receipt ${badShape}: `),
      },
    ]);
    await expect(readReceipts(pluginsDir)).rejects.toThrow(
      `Invalid JSON in plugin receipt ${badJson}`
    );
  });

  test.each([
    ['names another plugin', 'acme/bar'],
    ['is not a plugin id', 'acme/../../outside'],
  ])('a receipt whose id %s is broken, not loaded', async (_label, receiptId) => {
    const pluginsDir = tempRoot(await mkdtemp(join(tmpdir(), 'plugin-store-')));
    const receipt = {
      schemaVersion: 1,
      id: receiptId,
      manifest: {
        schemaVersion: 1,
        kind: 'forge',
        name: 'forge-foo',
        description: 'x',
        executable: 'archon-forge-foo',
      },
      tag: 'v1.0.0',
      commit: 'a'.repeat(40),
      installedAt: new Date().toISOString(),
      files: [{ path: 'archon-forge-foo', sha256: 'b'.repeat(64) }],
    };
    const file = await writeReceipt(pluginsDir, 'acme/foo', JSON.stringify(receipt));

    const { receipts, broken } = await scanReceipts(pluginsDir);
    expect(receipts).toEqual([]);
    expect(broken).toEqual([
      expect.objectContaining({
        id: 'acme/foo',
        file,
        invalidLocation: true,
        message: expect.stringContaining(`Invalid plugin receipt location ${file}`),
      }),
    ]);
  });

  test('ids whose folders differ only in case are each read as installed', async () => {
    const pluginsDir = tempRoot(await mkdtemp(join(tmpdir(), 'plugin-store-')));
    const ids = ['Acme/a', 'acme/b', 'acme/Repo/x', 'acme/repo/y'];
    for (const [index, id] of ids.entries()) {
      const receipt = index % 2 === 0 ? packReceipt(id) : forgeReceipt(id);
      await writeReceipt(pluginsDir, id, JSON.stringify(receipt));
    }
    // A provider this Archon cannot run is found by the id it was installed under, too.
    await writeReceipt(pluginsDir, providerReceipt.id, JSON.stringify(providerReceipt));

    const { receipts, broken } = await scanReceipts(pluginsDir);
    expect(receipts.map(receipt => receipt.id).sort()).toEqual([...ids].sort());
    expect(broken.map(({ id, unavailableReason }) => ({ id, unavailableReason }))).toEqual([
      { id: 'acme/provider', unavailableReason: 'provider-protocol' },
    ]);
    expect(broken[0].message).toContain('archon plugin update acme/provider');
  });

  test('a folder spelled in another case holds the receipt only where the disk ignores case', async () => {
    const pluginsDir = tempRoot(await mkdtemp(join(tmpdir(), 'plugin-store-')));
    const file = await writeReceipt(pluginsDir, 'ACME/b', JSON.stringify(forgeReceipt('acme/b')));
    const ignoresCase = existsSync(receiptPath(pluginsDir, 'acme/b'));

    const { receipts, broken } = await scanReceipts(pluginsDir);
    expect(receipts.map(receipt => receipt.id)).toEqual(ignoresCase ? ['acme/b'] : []);
    expect(broken).toEqual(
      ignoresCase ? [] : [expect.objectContaining({ id: 'ACME/b', file, invalidLocation: true })]
    );
  });

  test('reads a receipt a newer Archon wrote with keys this one does not know', async () => {
    const pluginsDir = tempRoot(await mkdtemp(join(tmpdir(), 'plugin-store-')));
    const forge = forgeReceipt('acme/forge');
    const pack = packReceipt('acme/pack');
    for (const receipt of [forge, pack]) {
      const newer = {
        ...receipt,
        installedBy: '0.99.0',
        manifest: { ...receipt.manifest, skills: ['review'] },
      };
      await writeReceipt(pluginsDir, receipt.id, JSON.stringify(newer));
    }

    expect(await scanReceipts(pluginsDir)).toEqual({ receipts: [forge, pack], broken: [] });
    expect(await readReceipts(pluginsDir)).toEqual([forge, pack]);
  });
});

const providerReceipt = {
  schemaVersion: 1,
  id: 'acme/provider',
  manifest: {
    schemaVersion: 1,
    kind: 'provider',
    name: 'example',
    description: 'test',
    executable: 'archon-provider-example',
  },
  tag: 'v0.13.0',
  commit: 'a'.repeat(40),
  installedAt: new Date(0).toISOString(),
  files: [{ path: 'archon-provider-example', sha256: 'b'.repeat(64) }],
  descriptor: {
    protocol: 2,
    id: 'example',
    displayName: 'Example',
    version: '0.13.0',
    credentials: { kind: 'static', specs: [] },
    configSchema: {},
    capabilities: {
      ...Object.fromEntries(Object.keys(providerCapabilitiesSchema.shape).map(key => [key, false])),
      backgroundWork: 'none',
      sessionFork: undefined,
      structuredOutputCorrection: undefined,
      knownToolNames: undefined,
      renamedTools: undefined,
    },
  },
};

test.each([
  ...MAINTAINED_PROVIDER_IDS.map(id => ({
    id: maintainedProviderPluginId(id),
    provider: id,
    command: `archon provider add ${id}`,
  })),
  { id: 'acme/provider', provider: 'example', command: 'archon plugin update acme/provider' },
  { id: 'acme/claude', provider: 'claude', command: 'archon plugin update acme/claude' },
])(
  'protocol mismatch for $id names both protocols and the appropriate command',
  async ({ id, provider, command }) => {
    const dir = tempRoot(await mkdtemp(join(tmpdir(), 'plugin-protocol-')));
    const receipt = {
      ...providerReceipt,
      id,
      manifest: { ...providerReceipt.manifest, executable: `archon-provider-${provider}` },
      files: [{ path: `archon-provider-${provider}`, sha256: 'b'.repeat(64) }],
      descriptor: { ...providerReceipt.descriptor, id: provider },
    };
    await writeReceipt(dir, id, JSON.stringify(receipt));
    expect(pluginReceiptSchema.safeParse(receipt).success).toBe(false);
    const { receipts, broken } = await scanReceipts(dir);
    expect(receipts).toEqual([]);
    expect(broken).toHaveLength(1);
    const sourceRemoval =
      MAINTAINED_PROVIDER_IDS.some(value => id === maintainedProviderPluginId(value)) &&
      !BUNDLED_IS_BINARY;
    const repair = sourceRemoval
      ? `Source checkouts run maintained providers from source. Remove this obsolete receipt: archon plugin remove ${id}`
      : `If ${join(dir, 'archon-provider-' + provider + (process.platform === 'win32' ? '.exe' : ''))} exists, move it aside before retrying. Run: ${command}`;
    expect(broken[0]).toMatchObject({
      incompatibleProviderReceipt: JSON.parse(JSON.stringify(receipt)),
      unavailableReason: 'provider-protocol',
      message: `Plugin unavailable: ${id} (provider '${provider}') uses protocol 2, but this Archon requires protocol ${PROVIDER_PLUGIN_PROTOCOL}. ${repair}`,
    });
    await expect(readReceipts(dir)).rejects.toThrow(
      sourceRemoval ? `archon plugin remove ${id}` : command
    );
  }
);

test('only a well-formed receipt with a different numeric protocol is classified as unavailable', async () => {
  const dir = tempRoot(await mkdtemp(join(tmpdir(), 'plugin-malformed-')));
  for (const receipt of [
    { ...providerReceipt, files: [{ path: '../escape', sha256: 'b'.repeat(64) }] },
    { ...providerReceipt, descriptor: { ...providerReceipt.descriptor, protocol: '2' } },
    {
      ...providerReceipt,
      descriptor: {
        ...providerReceipt.descriptor,
        protocol: PROVIDER_PLUGIN_PROTOCOL,
        credentials: null,
      },
    },
    { ...providerReceipt, descriptor: { ...providerReceipt.descriptor, credentials: null } },
  ]) {
    await writeReceipt(dir, providerReceipt.id, JSON.stringify(receipt));
    const { receipts, broken } = await scanReceipts(dir);
    expect(receipts).toEqual([]);
    expect(broken[0].unavailableReason).toBeUndefined();
    expect(broken[0].incompatibleProviderReceipt).toBeUndefined();
    expect(broken[0].message).toContain('Invalid plugin receipt');
  }
  await writeReceipt(
    dir,
    providerReceipt.id,
    JSON.stringify({
      ...providerReceipt,
      descriptor: { ...providerReceipt.descriptor, protocol: PROVIDER_PLUGIN_PROTOCOL },
    })
  );
  expect((await scanReceipts(dir)).broken).toEqual([]);
  expect(await readReceipts(dir)).toHaveLength(1);
});

test.each([...MAINTAINED_PROVIDER_IDS, 'example'])(
  'old %s receipt with a different directory ID stays malformed',
  async provider => {
    const dir = tempRoot(await mkdtemp(join(tmpdir(), 'plugin-location-')));
    const id = 'acme/elsewhere';
    const file = await writeReceipt(
      dir,
      id,
      JSON.stringify({
        ...providerReceipt,
        descriptor: { ...providerReceipt.descriptor, id: provider },
      })
    );
    const { receipts, broken } = await scanReceipts(dir);
    expect(receipts).toEqual([]);
    expect(broken).toHaveLength(1);
    expect(broken[0].unavailableReason).toBeUndefined();
    expect(broken[0].incompatibleProviderReceipt).toBeUndefined();
    expect(broken[0].message).toContain(`Invalid plugin receipt location ${file}`);
    expect(broken[0].message).toContain(providerReceipt.id);
    expect(broken[0].message).toContain(id);
    expect(broken[0].message).not.toContain('archon plugin update');
    expect(broken[0].message).not.toContain('archon provider add');
    await expect(readReceipts(dir)).rejects.toThrow('Invalid plugin receipt location');
  }
);

test('a future protocol retains validated evidence without becoming a usable receipt', async () => {
  const dir = tempRoot(await mkdtemp(join(tmpdir(), 'plugin-future-')));
  const receipt = {
    ...providerReceipt,
    descriptor: { ...providerReceipt.descriptor, protocol: PROVIDER_PLUGIN_PROTOCOL + 1 },
  };
  await writeReceipt(dir, receipt.id, JSON.stringify(receipt));
  const scan = await scanReceipts(dir);
  expect(scan.receipts).toEqual([]);
  expect(scan.broken[0].incompatibleProviderReceipt).toEqual(JSON.parse(JSON.stringify(receipt)));
  expect(pluginReceiptSchema.safeParse(receipt).success).toBe(false);
  await expect(readReceipts(dir)).rejects.toThrow('uses protocol');
});

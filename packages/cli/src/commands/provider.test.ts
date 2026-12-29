// @archon-test-isolated
import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import * as paths from '@archon/paths';
import * as telemetry from '@archon/paths/telemetry';
import type { PluginInstalledProperties } from '@archon/paths/telemetry-events';
import type { PluginEnvironment } from '@archon/core/plugins/common';
const replacePlugin = mock(async (_ref: string, _env: PluginEnvironment) => ({
  kind: 'provider',
  added: true,
  report: ['Installed it'],
}));
mock.module('@archon/core/plugins/install', () => ({
  replacePlugin,
  installPlugin: mock(),
  installPinnedPlugin: mock(),
}));
mock.module('@archon/paths', () => ({ ...paths, BUNDLED_IS_BINARY: true }));
const capturePluginInstalled = mock((_props: PluginInstalledProperties) => undefined);
mock.module('@archon/paths/telemetry', () => ({ ...telemetry, capturePluginInstalled }));
const { providerCommand } = await import('./provider');
const env = { pluginsDir: '/unused', projectDir: '/unused', archonVersion: '0.13.0' };
const error = spyOn(console, 'error').mockImplementation(() => undefined);
const log = spyOn(console, 'log').mockImplementation(() => undefined);
afterEach(() => {
  replacePlugin.mockClear();
  capturePluginInstalled.mockClear();
  error.mockClear();
  log.mockClear();
});

test('installs each requested first-party provider pinned to this CLI version', async () => {
  expect(await providerCommand('add', ['codex', 'pi'], env)).toBe(0);
  expect(replacePlugin.mock.calls).toEqual([
    ['coleam00/Archon/plugins/provider-codex@v0.13.0', env],
    ['coleam00/Archon/plugins/provider-pi@v0.13.0', env],
  ]);
  expect(log.mock.calls).toEqual([['Installed it'], ['Installed it']]);
});
test('reports each provider that was installed, and not the one that failed', async () => {
  replacePlugin.mockImplementationOnce(async () => ({ kind: 'provider', added: true, report: [] }));
  replacePlugin.mockImplementationOnce(async () => {
    throw new Error('no release');
  });
  expect(await providerCommand('add', ['codex', 'pi'], env)).toBe(1);
  expect(capturePluginInstalled.mock.calls).toEqual([
    [{ pluginId: 'coleam00/Archon/plugins/provider-codex', kind: 'provider', action: 'add' }],
  ]);
});

test('reports nothing for a provider that was already installed, as archon update moves it', async () => {
  replacePlugin.mockImplementationOnce(async () => ({
    kind: 'provider',
    added: false,
    report: [],
  }));
  expect(await providerCommand('add', ['codex'], env)).toBe(0);
  expect(capturePluginInstalled).not.toHaveBeenCalled();
});

test('reports nothing for a provider from a replaced GitHub address', async () => {
  for (const replaced of [{ githubUrl: 'http://127.0.0.1:1' }, { rawUrl: 'file:///tmp/raw' }])
    expect(await providerCommand('add', ['codex'], { ...env, ...replaced })).toBe(0);
  expect(capturePluginInstalled).not.toHaveBeenCalled();
});

test('invalid ids and command arity fail before any installation', async () => {
  for (const [command, ids] of [
    ['add', ['codex', 'third-party']],
    ['add', []],
    ['remove', ['pi']],
  ] as const) {
    expect(await providerCommand(command, ids, env)).toBe(1);
  }
  expect(replacePlugin).not.toHaveBeenCalled();
});
test('install is refused with add usage before any installation', async () => {
  expect(await providerCommand('install', ['codex'], env)).toBe(1);
  expect(error.mock.calls.flat().join('\n')).toContain('Usage: archon provider add <id...>');
  expect(replacePlugin).not.toHaveBeenCalled();
});

test('source checkouts refuse installation', async () => {
  mock.module('@archon/paths', () => ({ ...paths, BUNDLED_IS_BINARY: false }));
  expect(await providerCommand('add', ['claude'], env)).toBe(1);
  expect(error.mock.calls.flat().join('\n')).toContain(
    'Source checkouts run maintained providers from source'
  );
  expect(replacePlugin).not.toHaveBeenCalled();
});

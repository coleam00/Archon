// @archon-test-isolated
import { expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as paths from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { receiptPath } from '@archon/plugin-manifest/store';
import { loadPlatformPolicies } from './chat-plugins';
import { loadConfiguredChatPlugins } from './configured-chat-plugins';

const trackRoot = trackTempRoots();
const descriptor = {
  protocol: 'archon-chat/1',
  id: 'matrix',
  displayName: 'Matrix',
  version: '1',
  capabilities: { defaultWorkflowDispatch: 'background' },
  policy: { workspaceRetention: 'retain' },
} as const;

async function load(
  plugins: (peer: string) => unknown[]
): Promise<{ loaded: unknown; reasons: string[]; policies: unknown; configPath: string }> {
  const root = trackRoot(await mkdtemp(join(tmpdir(), 'configured-chat-')));
  const pluginsDir = join(root, 'plugins');
  const configPath = join(root, 'config.yaml');
  const peer = join(root, 'peer.ts');
  // Answers `initialize` with the fixture's descriptor under the id it was started with.
  await writeFile(
    peer,
    `const { createInterface } = await import('node:readline');
createInterface({ input: process.stdin }).on('line', line => {
  const result = { ...${JSON.stringify(descriptor)}, id: process.argv[2] };
  console.log(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(line).id, result }));
});`
  );
  const file = receiptPath(pluginsDir, 'owner/installed');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({
      schemaVersion: 1,
      id: 'owner/installed',
      manifest: {
        schemaVersion: 1,
        kind: 'chat',
        name: 'installed',
        description: 'Installed chat',
        executable: 'archon-chat-installed',
      },
      tag: 'v1',
      commit: 'a'.repeat(40),
      installedAt: new Date(0).toISOString(),
      files: [{ path: 'archon-chat-installed', sha256: 'b'.repeat(64) }],
      descriptor: { ...descriptor, id: 'installed' },
    })
  );
  await writeFile(configPath, JSON.stringify({ chat: { plugins: plugins(peer) } }));
  const logger = paths.createLogger('test');
  const error = spyOn(logger, 'error').mockImplementation(() => undefined);
  const factory = spyOn(paths, 'createLogger').mockReturnValue(logger);
  try {
    const loaded = await loadConfiguredChatPlugins(configPath, pluginsDir);
    const policies = await loadPlatformPolicies(
      join(root, 'none'),
      [{ id: 'web', workspaceRetention: 'age-based' }],
      loaded
    );
    return { loaded, policies, configPath, reasons: error.mock.calls.map(call => String(call[1])) };
  } finally {
    factory.mockRestore();
    error.mockRestore();
  }
}

test('an entry is started with its args and gives its platform its policy', async () => {
  const { loaded, reasons, policies } = await load(peer => [
    { plugin: 'matrix', command: process.execPath, args: [peer, 'matrix'] },
  ]);
  expect(reasons).toEqual([]);
  expect(loaded).toEqual([
    { descriptor, argv: [process.execPath, expect.stringContaining('peer.ts'), 'matrix'] },
  ]);
  expect(policies).toEqual([
    { id: 'web', workspaceRetention: 'age-based' },
    { id: 'matrix', workspaceRetention: 'retain' },
  ]);
});

test('each unusable entry is named with its file and reason, and the others still load', async () => {
  const entry = (plugin: string, ...args: string[]): object => ({
    plugin,
    command: process.execPath,
    args,
  });
  const { loaded, reasons, configPath } = await load(peer => [
    { plugin: 'relative', command: 'bin/plugin' },
    { ...entry('token', peer, 'token'), token_env: 'TOKEN' },
    entry('installed', peer, 'installed'),
    entry('web', peer, 'web'),
    entry('other', peer, 'another'),
    entry('broken', '--eval', 'process.exit(1)'),
    entry('matrix', peer, 'matrix'),
    entry('matrix', peer, 'matrix'),
  ]);
  expect(loaded).toEqual([expect.objectContaining({ descriptor })]);
  const reason = (index: number): string | undefined =>
    reasons.find(text => text.includes(`chat.plugins.${index} in '${configPath}'`));
  expect(reason(0)).toContain('plugin command must be an absolute executable path');
  expect(reason(1)).toContain('token_env');
  expect(reason(2)).toContain('installed plugin owner/installed');
  expect(reason(3)).toContain('host Web adapter');
  expect(reason(4)).toContain("the plugin's own id is another");
  expect(reason(5)).toContain('failed initialize');
  expect(reason(7)).toContain('belongs to chat.plugins.6');
  expect(reasons).toHaveLength(7);
});

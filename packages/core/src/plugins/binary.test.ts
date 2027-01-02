// @archon-test-isolated
import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginCheckFailure } from '@archon/paths/plugin-process';
import { trackTempRoots } from '@archon/paths/test-utils';
import { pluginInstalledFiles } from '@archon/plugin-manifest';
import { PluginProtocolMismatchError } from '@archon/provider-contract/plugin';
import { PluginCheckError } from '../inspect-plugin';
import * as chatPlugin from '../platforms/inspect-chat-plugin';
import * as providerPlugin from '../providers/inspect-provider-plugin';
import { installBinaryPlugin } from './binary';
import { mutationWorkPath } from './publish';
import type { ResolvedBinarySource } from './source';

const trackRoot = trackTempRoots();
afterEach(() => {
  mock.restore();
});

/** The message of an install whose check fails with `failure`, given the staged file's path. */
async function refusedInstall(
  kind: 'provider' | 'chat',
  failure: (stagedBinary: string) => Error
): Promise<string> {
  const pluginsDir = trackRoot(await mkdtemp(join(tmpdir(), 'archon-install-refusal-')));
  const work = mutationWorkPath(pluginsDir);
  await mkdir(work, { recursive: true });
  let staged = '';
  const inspect = async (executable: string): Promise<never> => {
    staged = executable;
    throw failure(executable);
  };
  spyOn(chatPlugin, 'inspectChatPlugin').mockImplementation(inspect);
  spyOn(providerPlugin, 'inspectProviderPlugin').mockImplementation(inspect);
  const manifest: ResolvedBinarySource['manifest'] = {
    schemaVersion: 1,
    kind,
    name: 'fixture',
    description: 'Fixture',
    executable: `archon-${kind}-fixture`,
  };
  const bytes = new TextEncoder().encode('fixture');
  const error: unknown = await installBinaryPlugin(
    { id: 'owner/repo', owner: 'owner', repo: 'repo', path: [] },
    { kind, tag: 'v1', commit: 'a'.repeat(40), manifest },
    [],
    [],
    undefined,
    { pluginsDir, archonVersion: '0.21.2' },
    async () =>
      pluginInstalledFiles(manifest, process.platform).map(path => ({
        path,
        bytes,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        label: path,
        digestSource: 'the fixture',
      }))
  ).then(
    () => undefined,
    (error: unknown) => error
  );
  if (!(error instanceof Error)) throw new Error('the plugin was installed');
  expect(staged).toContain('.partial');
  expect(error.message).toContain('owner/repo');
  expect(error.message).not.toContain('.partial');
  // Only the folder the plugin mutation lock owns and clears is there.
  expect((await readdir(pluginsDir)).map(entry => join(pluginsDir, entry))).toEqual([work]);
  return error.message;
}

describe.each(['provider', 'chat'] as const)('a refused %s plugin install', kind => {
  test('names the plugin and tells the kinds of failure apart', async () => {
    const failures: PluginCheckFailure[] = [
      { kind: 'did_not_start' },
      { kind: 'ended_early' },
      { kind: 'timed_out' },
      { kind: 'invalid_answer' },
      { kind: 'not_stopped', pid: 4242 },
    ];
    const messages: string[] = [];
    for (const failure of failures)
      messages.push(await refusedInstall(kind, staged => new PluginCheckError(staged, failure)));
    expect(new Set(messages).size).toBe(failures.length);
    expect(messages.at(-1)).toContain('4242');
  });

  test('names both protocols of a mismatch and no line of the stream', async () => {
    const message = await refusedInstall(
      kind,
      () => new PluginProtocolMismatchError('fixture', 1, 'host/1', 'plugin/2')
    );
    expect(message).toContain('host/1');
    expect(message).toContain('plugin/2');
    expect(message).not.toContain('line 1');
  });
});

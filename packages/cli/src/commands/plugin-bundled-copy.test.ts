import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { readBundledPacks } from '@archon/workflows/bundled-scope';
import { pluginCommand } from './plugin';

const track = trackTempRoots();

async function copy(name: string, projectDir: string): Promise<{ code: number; err: string }> {
  const log = spyOn(console, 'log').mockImplementation(() => undefined);
  const error = spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const code = await pluginCommand('copy', [name], {
      pluginsDir: join(projectDir, '..', 'plugins'),
      configPath: join(projectDir, '..', 'config.yaml'),
      archonVersion: '0.0.0-test',
      projectDir,
    });
    return { code, err: error.mock.calls.map(call => call.join(' ')).join('\n') };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

test('copy writes a bundled pack into the project exactly as the build bundles it', async () => {
  const packs = await readBundledPacks();
  const [name, files] = [...packs][0] ?? [];
  if (name === undefined || files === undefined) throw new Error('This build bundles no pack.');
  const project = track(await mkdtemp(join(tmpdir(), 'archon-bundled-copy-')));

  expect(await copy(name, project)).toEqual({ code: 0, err: '' });
  const target = join(project, '.archon', 'workflows', name);
  const written = (await readdir(target, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile())
    .map(entry =>
      join(entry.parentPath, entry.name)
        .slice(target.length + 1)
        .replaceAll('\\', '/')
    )
    .sort();
  expect(written).toEqual([...files.keys()].sort());
  for (const [path, content] of files)
    expect(await readFile(join(target, path), 'utf8')).toBe(content.toString());

  const again = await copy(name, project);
  expect(again.code).toBe(1);
  expect(again.err).toContain('already exists');
});

test('copy of a name no bundled pack has fails and names the bundled packs', async () => {
  const project = track(await mkdtemp(join(tmpdir(), 'archon-bundled-copy-')));
  const result = await copy('no-such-pack', project);
  expect(result.code).toBe(1);
  expect(result.err).toContain('no-such-pack is not a bundled pack');
});

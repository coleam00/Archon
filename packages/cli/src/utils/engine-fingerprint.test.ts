import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { loadEngine } from './engine-fingerprint';

const track = trackTempRoots();
const testOnPosixHost = test.skipIf(process.platform === 'win32');

async function scratch(): Promise<string> {
  return realpath(track(await mkdtemp(join(tmpdir(), 'archon-loaded-engine-'))));
}

/** A stand-in executable: a script, never a copied system binary. */
async function stub(path: string): Promise<string> {
  await mkdir(resolve(path, '..'), { recursive: true });
  await writeFile(path, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return path;
}

describe('loadEngine', () => {
  testOnPosixHost(
    'after a Homebrew-style upgrade, runs the installed engine through the prefix link',
    async () => {
      const root = await scratch();
      const loadedFile = await stub(join(root, 'Cellar', 'archon', '1.0', 'bin', 'archon'));
      const link = join(root, 'bin', 'archon');
      await mkdir(join(root, 'bin'));
      await symlink(loadedFile, link);

      const engine = loadEngine(loadedFile, true);
      expect(engine.changed()).toBe(false);

      // The upgrade installs 2.0, repoints the link and deletes the loaded file.
      const installedFile = await stub(join(root, 'Cellar', 'archon', '2.0', 'bin', 'archon'));
      await rm(link);
      await symlink(installedFile, link);
      await rm(loadedFile);

      expect(engine.changed()).toBe(true);
      expect(engine.programArguments[0]).toBe(link);
      expect(await realpath(engine.programArguments[0])).toBe(installedFile);
    }
  );

  testOnPosixHost('a real-file install runs the file it loaded', async () => {
    const file = await stub(join(await scratch(), '.archon', 'bin', 'archon'));
    expect(loadEngine(file, true).programArguments[0]).toBe(file);
  });
});

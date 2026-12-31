import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { engineFingerprint, loadEngine } from './engine-fingerprint';
import { readSourceCommit } from './source-commit';
import { trackTempRoots } from './test-utils';

const track = trackTempRoots();
const testOnPosixHost = test.skipIf(process.platform === 'win32');

/** A stand-in executable of `version`: a script, never a copied system binary. */
async function release(path: string, version: string): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `#!/bin/sh\n# ${version}\nexit 0\n`, { mode: 0o755 });
  return path;
}

async function scratch(): Promise<string> {
  return realpath(track(await mkdtemp(join(tmpdir(), 'archon-engine-'))));
}

test('a binary replaced in place is a changed engine', async () => {
  const file = await release(join(await scratch(), '.archon', 'bin', 'archon'), '1.0');
  const engine = loadEngine(file, true);
  expect(engine.changed()).toBe(false);
  await release(file, '1.10');
  expect(engine.changed()).toBe(true);
});

testOnPosixHost.each(['deletes', 'keeps'])(
  'a Homebrew upgrade that %s the old version is a changed engine',
  async old => {
    const root = await scratch();
    const keg = (version: string) => join(root, 'Cellar', 'archon', version, 'bin', 'archon');
    const link = join(root, 'bin', 'archon');
    await mkdir(dirname(link));
    const running = await release(keg('1.0'), '1.0');
    await symlink(running, link);
    // The process runs the versioned file, not the link.
    const engine = loadEngine(running, true);
    expect(engine.changed()).toBe(false);

    const installed = await release(keg('2.0'), '2.0');
    await rm(link);
    await symlink(installed, link);
    if (old === 'deletes') await rm(join(root, 'Cellar', 'archon', '1.0'), { recursive: true });
    expect(engine.changed()).toBe(true);
  }
);

test('a binary that could not be read at load never reads as changed', async () => {
  const file = join(await scratch(), 'archon');
  const engine = loadEngine(file, true);
  await release(file, '1.0');
  expect(engine.changed()).toBe(false);
});

test('a source engine is named by the commit of the checkout it runs from', () => {
  const root = resolve(import.meta.dir, '..', '..', '..');
  expect(engineFingerprint(undefined, false)).toBe(readSourceCommit(root));
});

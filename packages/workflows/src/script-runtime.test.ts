import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { scriptRuntimeOnHostPath } from './script-runtime';

const trackTempRoot = trackTempRoots();

/** The stub's file name: Windows finds a command by its extension, POSIX by its mode bit. */
const BUN_FILE = process.platform === 'win32' ? 'bun.exe' : 'bun';

/** A run directory holding a `bun` stub in `bin`, executable unless `executable` is false. */
async function runDirWithBun(executable = true): Promise<{ cwd: string; bin: string }> {
  const cwd = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-runtime-')));
  const bin = join(cwd, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, BUN_FILE), '#!/bin/sh\nexit 0\n');
  if (executable) await chmod(join(bin, BUN_FILE), 0o755);
  return { cwd, bin };
}

describe('scriptRuntimeOnHostPath', () => {
  test('finds a runtime on the PATH the run gets', async () => {
    const { cwd, bin } = await runDirWithBun();
    expect(scriptRuntimeOnHostPath('bun', { cwd, envVars: { PATH: bin } })).toBe(true);
    expect(scriptRuntimeOnHostPath('uv', { cwd, envVars: { PATH: bin } })).toBe(false);
    expect(scriptRuntimeOnHostPath('bun', { cwd, envVars: { PATH: '' } })).toBe(false);
  });

  // Windows has no executable bit to withhold.
  test.skipIf(process.platform === 'win32')(
    'a runtime on the PATH that is not executable is not found, as the spawn would not find it',
    async () => {
      const { cwd, bin } = await runDirWithBun(false);
      expect(scriptRuntimeOnHostPath('bun', { cwd, envVars: { PATH: bin } })).toBe(false);
    }
  );

  // POSIX resolves a relative PATH entry after the child's chdir. Bun's Windows lookup, for its
  // spawn and `Bun.which` alike, resolves it against this process's directory instead.
  test.skipIf(process.platform === 'win32')(
    'a relative PATH entry resolves against the run directory',
    async () => {
      const { cwd } = await runDirWithBun();
      expect(scriptRuntimeOnHostPath('bun', { cwd, envVars: { PATH: 'bin' } })).toBe(true);
      expect(scriptRuntimeOnHostPath('bun', { cwd: tmpdir(), envVars: { PATH: 'bin' } })).toBe(
        false
      );
    }
  );

  test("the project env's PATH decides over the process PATH", async () => {
    const { cwd, bin } = await runDirWithBun();
    const processPath = process.env.PATH;
    process.env.PATH = '';
    try {
      expect(scriptRuntimeOnHostPath('bun', { cwd })).toBe(false);
      expect(scriptRuntimeOnHostPath('bun', { cwd, envVars: { PATH: bin } })).toBe(true);
    } finally {
      process.env.PATH = processPath;
    }
  });
});

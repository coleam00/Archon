import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { scriptRuntimeOnHostPath } from './script-runtime';

const trackTempRoot = trackTempRoots();

/** A run directory holding `bin/bun`, a stub that is executable unless `executable` is false. */
async function runDirWithBun(executable = true): Promise<{ cwd: string; bin: string }> {
  const cwd = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-runtime-')));
  const bin = join(cwd, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'bun'), '#!/bin/sh\nexit 0\n');
  if (executable) await chmod(join(bin, 'bun'), 0o755);
  return { cwd, bin };
}

describe('scriptRuntimeOnHostPath', () => {
  test('finds an executable runtime on the PATH the run gets', async () => {
    const { cwd, bin } = await runDirWithBun(false);
    // On PATH but not executable: the spawn would not find it either.
    expect(scriptRuntimeOnHostPath('bun', { cwd, envVars: { PATH: bin } })).toBe(false);
    await chmod(join(bin, 'bun'), 0o755);
    expect(scriptRuntimeOnHostPath('bun', { cwd, envVars: { PATH: bin } })).toBe(true);
    expect(scriptRuntimeOnHostPath('uv', { cwd, envVars: { PATH: bin } })).toBe(false);
    expect(scriptRuntimeOnHostPath('bun', { cwd, envVars: { PATH: '' } })).toBe(false);
  });

  test('a relative PATH entry resolves against the run directory', async () => {
    const { cwd } = await runDirWithBun();
    expect(scriptRuntimeOnHostPath('bun', { cwd, envVars: { PATH: 'bin' } })).toBe(true);
    expect(scriptRuntimeOnHostPath('bun', { cwd: tmpdir(), envVars: { PATH: 'bin' } })).toBe(false);
  });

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

import { describe, expect, test } from 'bun:test';
import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { scriptRuntimeOnHostPath } from './script-runtime';

const trackTempRoot = trackTempRoots();

/** A directory holding an executable stub named `bun`. */
async function dirWithBun(): Promise<string> {
  const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-runtime-')));
  const stub = join(dir, 'bun');
  await writeFile(stub, '#!/bin/sh\nexit 0\n');
  await chmod(stub, 0o755);
  return dir;
}

describe('scriptRuntimeOnHostPath', () => {
  test('finds the runtime on the PATH the run gets', async () => {
    const dir = await dirWithBun();
    expect(scriptRuntimeOnHostPath('bun', { PATH: dir })).toBe(true);
    expect(scriptRuntimeOnHostPath('uv', { PATH: dir })).toBe(false);
    expect(scriptRuntimeOnHostPath('bun', { PATH: '' })).toBe(false);
  });

  test("the project env's PATH decides over the process PATH", async () => {
    const dir = await dirWithBun();
    const processPath = process.env.PATH;
    process.env.PATH = '';
    try {
      expect(scriptRuntimeOnHostPath('bun')).toBe(false);
      expect(scriptRuntimeOnHostPath('bun', { PATH: dir })).toBe(true);
    } finally {
      process.env.PATH = processPath;
    }
  });
});

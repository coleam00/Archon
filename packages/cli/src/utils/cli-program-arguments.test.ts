import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { archonCliInvocation } from '@archon/paths/cli-command';
import { removeTempTree, trackTempRoots } from '@archon/paths/test-utils';
import { installationOf } from './cli-program-arguments';

const track = trackTempRoots();

async function scratch(): Promise<string> {
  return realpath(track(await mkdtemp(join(tmpdir(), 'archon-invoked-'))));
}

/** A stand-in executable: a script, never a copied system binary. */
async function stub(path: string): Promise<string> {
  await mkdir(resolve(path, '..'), { recursive: true });
  await writeFile(path, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return path;
}

describe('installationOf', () => {
  test("a source job an earlier version recorded without Bun's flag is still this install's", async () => {
    const [bun, ...rest] = archonCliInvocation();
    const entry = rest.at(-1) ?? '';
    const here = await realpath(entry);
    expect(installationOf([bun, ...rest, 'workflow', 'wake'], false)).toBe(here);
    expect(installationOf([bun, entry, 'workflow', 'wake'], false)).toBe(here);

    const other = await stub(join(await scratch(), 'cli.ts'));
    expect(installationOf([bun, '--no-env-file', other, 'workflow', 'wake'], false)).toBe(other);
    expect(installationOf([bun, other, 'workflow', 'wake'], false)).toBe(other);
  });
});

describe('source CLI re-invocation', () => {
  // From source, archonCliInvocation() re-invokes Bun on <path>/cli.ts, and a
  // detached child (`start execute`, background runs) is spawned with the
  // launch's own working directory rather than packages/cli. Module resolution
  // must therefore not depend on packages/cli's tsconfig paths.
  test('the CLI entry starts from an unrelated working directory', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'archon-cli-cwd-'));
    try {
      const entry = resolve(import.meta.dir, '..', 'cli.ts');
      const child = Bun.spawnSync([process.execPath, entry, '--version'], {
        cwd,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(child.stderr.toString()).not.toContain('Cannot find module');
      expect(child.exitCode).toBe(0);
    } finally {
      await removeTempTree(cwd);
    }
  }, 60_000);
});

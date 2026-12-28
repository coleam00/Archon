import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { archonCliInvocation } from '@archon/paths/cli-command';
import { removeTempTree, trackTempRoots } from '@archon/paths/test-utils';
import { installationOf, stableExecutable } from './cli-program-arguments';

const track = trackTempRoots();
const testOnPosixHost = test.skipIf(process.platform === 'win32');

async function scratch(): Promise<string> {
  return realpath(track(await mkdtemp(join(tmpdir(), 'archon-invoked-'))));
}

/** A stand-in executable: a script, never a copied system binary. */
async function stub(path: string): Promise<string> {
  await mkdir(resolve(path, '..'), { recursive: true });
  await writeFile(path, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return path;
}

/**
 * An executable kept per version, as Homebrew keeps it: the file in the version's directory,
 * the version's own `bin` link to it when `inKeg`, and the prefix's `bin` link a package
 * manager repoints on upgrade.
 */
async function versionedInstall(
  name: string,
  options: { inKeg?: boolean } = {}
): Promise<{ root: string; link: string; file: string }> {
  const root = await scratch();
  const version = join(root, 'Cellar', name, '1.0');
  const file = await stub(join(version, options.inKeg ? 'libexec' : 'bin', name));
  let target = file;
  if (options.inKeg) {
    target = join(version, 'bin', name);
    await mkdir(join(version, 'bin'));
    await symlink(file, target);
  }
  const link = join(root, 'bin', name);
  await mkdir(join(root, 'bin'));
  await symlink(target, link);
  return { root, link, file };
}

describe('stableExecutable', () => {
  testOnPosixHost.each(['archon', 'bun'])(
    'takes the prefix link to a versioned %s, from the running file alone',
    async name => {
      const { link, file } = await versionedInstall(name);
      expect(stableExecutable(file)).toBe(link);
    }
  );

  testOnPosixHost('takes the outermost link, not one inside the versioned directory', async () => {
    const { link, file } = await versionedInstall('archon', { inKeg: true });
    expect(stableExecutable(file)).toBe(link);
  });

  testOnPosixHost('never takes a link that leads to another version', async () => {
    const { root, file } = await versionedInstall('archon');
    const newer = await stub(join(root, 'Cellar', 'archon', '2.0', 'bin', 'archon'));
    await rm(join(root, 'bin', 'archon'));
    await symlink(newer, join(root, 'bin', 'archon'));
    expect(stableExecutable(file)).toBe(file);
  });

  testOnPosixHost('keeps a real-file install and an executable that does not resolve', async () => {
    const root = await scratch();
    const file = await stub(join(root, '.archon', 'bin', 'archon'));
    expect(stableExecutable(file)).toBe(file);
    expect(stableExecutable(join(root, 'gone', 'archon'))).toBe(join(root, 'gone', 'archon'));
  });
});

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
  // detached child (`trigger execute`, background runs) is spawned with the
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

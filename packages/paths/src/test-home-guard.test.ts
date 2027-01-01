import { describe, expect, it } from 'bun:test';
import fsDefault, {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import * as fsNamespace from 'node:fs';
import { rm } from 'node:fs/promises';
import osDefault, { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { installedTestHomeGuard, refusedRemoval } from './test-home-guard';
import { removeTempTree } from './test-utils';

// The preload (scripts/test-preload.ts) installed the guard with the real home captured
// before it pointed HOME at a scratch directory. The probe path does not exist, so a guard
// that failed to throw would remove nothing.

describe('refusedRemoval', () => {
  const guard = {
    protectedRoots: ['/home/op', '/home/op/.archon'],
    allowedRoots: ['/home/op/.archon/workspaces/p/worktrees/w', '/home/op/AppData/Local/Temp'],
  };

  it('refuses the real home, ~/.archon and anything under them', () => {
    expect(refusedRemoval('/home/op', guard)).toBe('/home/op');
    expect(refusedRemoval('/home/op/.archon', guard)).toBe('/home/op');
    expect(refusedRemoval('/home/op/.archon/triggers', guard)).toBe('/home/op');
    expect(refusedRemoval('/home/op/.archon/archon.db-wal', guard)).toBe('/home/op');
    expect(refusedRemoval('/home/op/x/../.archon/config.yaml', guard)).toBe('/home/op');
  });

  it('allows paths under an allowed root, but not the allowed root itself', () => {
    expect(refusedRemoval('/home/op/.archon/workspaces/p/worktrees/w/node_modules/x', guard)).toBe(
      undefined
    );
    expect(refusedRemoval('/home/op/AppData/Local/Temp/archon-x', guard)).toBe(undefined);
    expect(refusedRemoval('/home/op/.archon/workspaces/p/worktrees/w', guard)).toBe('/home/op');
  });

  it('allows paths outside every protected root', () => {
    expect(refusedRemoval('/tmp/archon-test-home-1/archon.db', guard)).toBe(undefined);
    expect(refusedRemoval('/home/operator2/file', guard)).toBe(undefined);
  });
});

describe('the installed guard', () => {
  it('points ~ at a scratch home, not the real one', () => {
    const guard = installedTestHomeGuard();
    expect(homedir()).toContain('archon-test-user-home-');
    expect(osDefault.homedir()).toBe(homedir());
    expect(guard?.protectedRoots).not.toContain(homedir());
  });

  it('throws with a stack for a removal in a protected tree, in every import form', async () => {
    const guard = installedTestHomeGuard();
    if (!guard) throw new Error('the test preload did not install the home guard');
    const inRealHome = join(guard.protectedRoots[0], '.archon', 'archon-guard-probe-missing');
    for (const remove of [
      () => rmSync(inRealHome, { recursive: true, force: true }),
      () => fsNamespace.rmSync(inRealHome, { force: true }),
      () => fsDefault.rmSync(inRealHome, { force: true }),
      () => (require('node:fs') as typeof fsNamespace).rmSync(inRealHome, { force: true }),
      () => unlinkSync(inRealHome),
      () => fsNamespace.rmdirSync(inRealHome),
    ]) {
      expect(remove).toThrow(/Test home guard refused/);
    }
    await expect(rm(inRealHome, { recursive: true, force: true })).rejects.toThrow(
      /Test home guard refused/
    );
    await expect(fsDefault.promises.unlink(inRealHome)).rejects.toThrow(/Test home guard refused/);
    expect(() => fsDefault.rm(inRealHome, { force: true }, () => {})).toThrow(
      /Test home guard refused/
    );
  });

  it('refuses a removal through a scratch symlink into the real home', async () => {
    const guard = installedTestHomeGuard();
    if (!guard) throw new Error('the test preload did not install the home guard');
    const root = mkdtempSync(join(tmpdir(), 'archon-home-guard-link-'));
    try {
      symlinkSync(guard.protectedRoots[0], join(root, 'home'), 'dir');
      const throughLink = join(root, 'home', '.archon', 'archon-guard-probe-missing');
      expect(() => rmSync(throughLink, { recursive: true, force: true })).toThrow(
        /Test home guard refused/
      );
      // Removing the link itself removes only the link.
      unlinkSync(join(root, 'home'));
    } finally {
      await removeTempTree(root);
    }
  });

  it('lets a test remove what it created under its temp root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-home-guard-'));
    try {
      mkdirSync(join(root, 'a', 'b'), { recursive: true });
      writeFileSync(join(root, 'a', 'file'), 'x');
      unlinkSync(join(root, 'a', 'file'));
      rmSync(join(root, 'a', 'b'), { recursive: true });
      await rm(join(root, 'a'), { recursive: true });
      expect(fsNamespace.existsSync(join(root, 'a'))).toBe(false);
    } finally {
      await removeTempTree(root);
    }
  });
});

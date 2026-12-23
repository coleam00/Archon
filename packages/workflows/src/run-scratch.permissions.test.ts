/**
 * Removal failures that need a chmod-based access denial, which Windows does not have and root
 * ignores. The other run-scratch tests are in run-scratch.test.ts, which runs in the Windows set.
 */
import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import {
  getArchonWorkspacesPath,
  getRunArtifactsDirForRoot,
  getRunScratchDir,
} from '@archon/paths/archon-paths';
import { captureLogLines, trackTempRoots } from '@archon/paths/test-utils';
import { makeRun } from './engine-contract-fixtures';
import { releaseEndedRun, removeRunScratch } from './run-scratch';
import { NO_RUN_HOLDS } from './test-utils';

const trackTempRoot = trackTempRoots();

function runStorage(): { id: string; root: string; artifactsDir: string } {
  const id = crypto.randomUUID();
  const root = trackTempRoot(join(getArchonWorkspacesPath(), '_cwd', `run-scratch-${id}`));
  return { id, root, artifactsDir: getRunArtifactsDirForRoot(root, id) };
}

const signature = 'Signature: 8a477f597d28d172789f06886806bc55';

async function tagged(path: string, content = signature): Promise<void> {
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'CACHEDIR.TAG'), content);
}

// The terminal status write is authoritative, so a scratch entry that cannot be deleted
// must not fail the executor exit, an operator's cancel or a container teardown.
test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a removal that fails resolves instead of throwing',
  async () => {
    const { artifactsDir } = runStorage();
    const locked = join(getRunScratchDir(artifactsDir), 'locked');
    await mkdir(join(locked, 'checkout'), { recursive: true });
    await chmod(locked, 0o500);
    try {
      await removeRunScratch(artifactsDir, {});
      expect(existsSync(join(locked, 'checkout'))).toBe(true);
    } finally {
      await chmod(locked, 0o700);
    }
  }
);

// The operator reads these lines in the cancel answer, so each names what is still on disk.
test.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
  { what: 'scratch', blocked: '.archon/scratch/locked', kept: '.archon/scratch' },
  { what: 'scratch whose parent cannot be read', blocked: '.', kept: '.archon/scratch' },
  { what: 'tagged cache', blocked: 'cache', kept: 'cache' },
])('an ended run reports the $what it could not remove', async ({ blocked, kept }) => {
  const { id, root, artifactsDir } = runStorage();
  await mkdir(join(getRunScratchDir(artifactsDir), 'locked', 'checkout'), { recursive: true });
  await tagged(join(artifactsDir, 'cache'));
  const locked = join(artifactsDir, blocked);
  await chmod(locked, blocked === '.' ? 0o400 : 0o500);
  const run = makeRun({
    id,
    status: 'cancelled',
    output_root: root,
    working_path: null,
    metadata: { execution_owner: { host: hostname(), pid: process.pid } },
  });
  try {
    const lines = await releaseEndedRun(
      { store: { ...NO_RUN_HOLDS, getWorkflowRun: async () => run } },
      id
    );
    expect(lines).toEqual([
      expect.stringContaining(`Run ${id} kept ${join(artifactsDir, kept)}: `),
    ]);
  } finally {
    await chmod(locked, 0o700);
  }
  expect(existsSync(join(artifactsDir, kept))).toBe(true);
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([0o500, 0o300])(
  'failed cache deletion (%i permissions) is logged, independent siblings and scratch still clean',
  async mode => {
    const { artifactsDir } = runStorage();
    const blocked = join(artifactsDir, 'blocked');
    await tagged(blocked);
    await mkdir(join(blocked, 'child'));
    await tagged(join(artifactsDir, 'independent'));
    await mkdir(getRunScratchDir(artifactsDir), { recursive: true });
    await chmod(blocked, mode);
    const capture = captureLogLines();
    try {
      await removeRunScratch(artifactsDir, { workflowRunId: 'blocked-run' });
      expect(existsSync(blocked)).toBe(true);
      if (mode === 0o300)
        expect(capture.lines.some(line => line.msg === 'run_scratch.cache_measure_failed')).toBe(
          true
        );
      expect(existsSync(join(artifactsDir, 'independent'))).toBe(false);
      expect(existsSync(getRunScratchDir(artifactsDir))).toBe(false);
      expect(
        capture.lines.some(
          line => line.msg === 'run_scratch.cache_remove_failed' && line.path === blocked
        )
      ).toBe(true);
      expect(
        capture.lines.some(
          line => line.msg === 'run_scratch.cache_removed' && line.path === 'blocked'
        )
      ).toBe(false);
    } finally {
      capture.restore();
      await chmod(blocked, 0o700);
    }
  }
);

/**
 * Removal failures that need a chmod-based access denial, which Windows does not have and root
 * ignores. The other run-scratch tests are in run-scratch.test.ts, which runs in the Windows set.
 */
import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import {
  getArchonWorkspacesPath,
  getNodeScratchDir,
  getRunArtifactsDirForRoot,
  getRunScratchDir,
} from '@archon/paths/archon-paths';
import { captureLogLines, trackTempRoots } from '@archon/paths/test-utils';
import { makeRun } from './engine-contract-fixtures';
import { releaseEndedRun, releaseNodeScratch, removeRunScratch } from './run-scratch';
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
    const scratch = getRunScratchDir(artifactsDir);
    await mkdir(scratch, { recursive: true });
    const locked = dirname(scratch);
    await chmod(locked, 0o500);
    try {
      await removeRunScratch(artifactsDir, {});
      expect(existsSync(scratch)).toBe(true);
    } finally {
      await chmod(locked, 0o700);
    }
  }
);

// The operator reads these lines in the cancel answer, so each names what is still on disk.
test.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
  { what: 'scratch', blocked: '.archon', kept: '.archon/scratch' },
  { what: 'scratch whose parent cannot be read', blocked: '.', kept: '.archon/scratch' },
  { what: 'tagged cache', blocked: 'held', kept: 'held/cache' },
])('an ended run reports the $what it could not remove', async ({ blocked, kept }) => {
  const { id, root, artifactsDir } = runStorage();
  await mkdir(getRunScratchDir(artifactsDir), { recursive: true });
  await tagged(join(artifactsDir, 'held', 'cache'));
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

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'failed cache deletion is logged, independent siblings and scratch still clean',
  async () => {
    const { artifactsDir } = runStorage();
    const held = join(artifactsDir, 'held');
    const blocked = join(held, 'blocked');
    await tagged(blocked);
    await tagged(join(artifactsDir, 'independent'));
    await mkdir(getRunScratchDir(artifactsDir), { recursive: true });
    await chmod(held, 0o500);
    const capture = captureLogLines();
    try {
      await removeRunScratch(artifactsDir, { workflowRunId: 'blocked-run' });
      expect(existsSync(blocked)).toBe(true);
      expect(existsSync(join(artifactsDir, 'independent'))).toBe(false);
      expect(existsSync(getRunScratchDir(artifactsDir))).toBe(false);
      expect(
        capture.lines.some(
          line => line.msg === 'run_scratch.cache_remove_failed' && line.path === blocked
        )
      ).toBe(true);
      expect(
        capture.lines.some(
          line => line.msg === 'run_scratch.cache_removed' && line.path === 'held/blocked'
        )
      ).toBe(false);
    } finally {
      capture.restore();
      await chmod(held, 0o700);
    }
  }
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a tagged cache that cannot be listed is not measured, which is logged, and is still removed',
  async () => {
    const { artifactsDir } = runStorage();
    const cache = join(artifactsDir, 'cache');
    await tagged(cache);
    await mkdir(join(cache, 'child'));
    await chmod(cache, 0o300);
    const capture = captureLogLines();
    try {
      await removeRunScratch(artifactsDir, {});
      expect(capture.lines.some(line => line.msg === 'run_scratch.cache_measure_failed')).toBe(
        true
      );
    } finally {
      capture.restore();
    }
    expect(existsSync(cache)).toBe(false);
  }
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
  {
    what: "a run's",
    scratchOf: getRunScratchDir,
    release: (artifactsDir: string) => removeRunScratch(artifactsDir, {}),
  },
  {
    what: "a node's",
    scratchOf: (artifactsDir: string) => getNodeScratchDir(artifactsDir, 'node'),
    release: (artifactsDir: string) =>
      releaseNodeScratch({
        artifactsDir,
        invocationId: 'node',
        repoPath: artifactsDir,
        execContext: { kind: 'host' },
        logContext: {},
      }),
  },
])('$what scratch goes with the folders a command locked in it', async ({ scratchOf, release }) => {
  const { artifactsDir } = runStorage();
  const scratch = scratchOf(artifactsDir);
  for (const mode of [0o600, 0o000]) {
    const locked = join(scratch, `locked-${mode}`);
    await mkdir(join(locked, 'inner'), { recursive: true });
    await chmod(locked, mode);
  }
  await release(artifactsDir);
  expect(existsSync(scratch)).toBe(false);
});

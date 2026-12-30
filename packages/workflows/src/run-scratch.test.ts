// @archon-test-windows
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileAsync } from '@archon/git';
import {
  getArchonWorkspacesPath,
  getRunArtifactsDirForRoot,
  getRunScratchDir,
  RUN_ARTIFACTS_ENGINE_SUBDIR,
} from '@archon/paths/archon-paths';
import { captureLogLines, trackTempRoots } from '@archon/paths/test-utils';
import {
  enterRunExecution,
  noExecutorCanWrite,
  releaseEndedRun,
  releaseRunScratch,
  removeRunScratch,
} from './run-scratch';
import { makeRun } from './engine-contract-fixtures';
import type { Hold } from './schemas/hold';
import { NO_RUN_HOLDS } from './test-utils';

const trackTempRoot = trackTempRoots();

function ownedBy(pid: number, host = hostname()): Record<string, unknown> {
  return { execution_owner: { host, pid } };
}

function runStorage(): { id: string; root: string; artifactsDir: string } {
  const id = crypto.randomUUID();
  const root = trackTempRoot(join(getArchonWorkspacesPath(), '_cwd', `run-scratch-${id}`));
  return { id, root, artifactsDir: getRunArtifactsDirForRoot(root, id) };
}

test('keeps the scratch of a run a run hold names', async () => {
  const { id, root, artifactsDir } = runStorage();
  const scratch = getRunScratchDir(artifactsDir);
  await mkdir(scratch, { recursive: true });
  const run = { id, output_root: root, working_path: null, metadata: ownedBy(process.pid) };
  const hold: Hold = {
    id: 'hold',
    target: { scope: 'run', runId: id },
    setBy: 'engine',
    setAt: new Date().toISOString(),
    reason: null,
    setId: 'hold',
    until: null,
  };

  await releaseRunScratch(
    { ...NO_RUN_HOLDS, listHolds: async () => ({ holds: [hold], allows: [] }) },
    run
  );
  expect(existsSync(scratch)).toBe(true);
  await releaseRunScratch(NO_RUN_HOLDS, run);
  expect(existsSync(scratch)).toBe(false);
});

test('retains untagged evidence when releasing scratch', async () => {
  const { id, root, artifactsDir } = runStorage();
  const checkout = join(getRunScratchDir(artifactsDir), 'bisect', 'node_modules', 'pkg');
  await mkdir(checkout, { recursive: true });
  await writeFile(join(artifactsDir, 'report.md'), 'evidence');

  await releaseRunScratch(NO_RUN_HOLDS, {
    id,
    output_root: root,
    working_path: null,
    metadata: ownedBy(process.pid),
  });

  expect(existsSync(getRunScratchDir(artifactsDir))).toBe(false);
  expect(existsSync(join(artifactsDir, RUN_ARTIFACTS_ENGINE_SUBDIR))).toBe(true);
  expect(existsSync(join(artifactsDir, 'report.md'))).toBe(true);
});

test("a container run's scratch is left for its container teardown", async () => {
  const { id, root, artifactsDir } = runStorage();
  const checkout = join(getRunScratchDir(artifactsDir), 'bisect', '.git');
  await mkdir(checkout, { recursive: true });
  const cache = join(artifactsDir, 'cache');
  await tagged(cache);

  await releaseRunScratch(NO_RUN_HOLDS, {
    id,
    output_root: root,
    working_path: null,
    metadata: { ...ownedBy(process.pid), isolation: 'container' },
  });

  expect(existsSync(checkout)).toBe(true);
  expect(existsSync(cache)).toBe(true);
});

test('scratch is kept while a process on this host may still execute the run', async () => {
  const { id, root, artifactsDir } = runStorage();
  const checkout = join(getRunScratchDir(artifactsDir), 'bisect', '.git');
  await mkdir(checkout, { recursive: true });
  const cache = join(artifactsDir, 'cache');
  await tagged(cache);

  await releaseRunScratch(NO_RUN_HOLDS, {
    id,
    output_root: root,
    working_path: null,
    metadata: ownedBy(process.ppid),
  });

  expect(existsSync(checkout)).toBe(true);
  expect(existsSync(cache)).toBe(true);
});

// A run another process resumed before the cancel names that process only in the row read after it.
test('an ended run is released by the row as it reads after the end, its images after its scratch', async () => {
  const { id, root, artifactsDir } = runStorage();
  const scratch = getRunScratchDir(artifactsDir);
  await mkdir(scratch, { recursive: true });
  const scratchAtImageRelease: boolean[] = [];
  const release = (pid: number): Promise<string[]> =>
    releaseEndedRun(
      {
        store: {
          ...NO_RUN_HOLDS,
          getWorkflowRun: async () =>
            makeRun({
              id,
              status: 'cancelled',
              output_root: root,
              working_path: null,
              metadata: ownedBy(pid),
            }),
        },
        releaseRunResources: async () => {
          scratchAtImageRelease.push(existsSync(scratch));
        },
      },
      id
    );

  expect(await release(process.ppid)).toEqual([]);
  expect(await release(process.pid)).toEqual([]);
  expect(scratchAtImageRelease).toEqual([true, false]);
});

test('an ended run whose holds cannot be read keeps its scratch and says so', async () => {
  const { id, root, artifactsDir } = runStorage();
  await mkdir(getRunScratchDir(artifactsDir), { recursive: true });
  const run = makeRun({
    id,
    output_root: root,
    working_path: null,
    metadata: ownedBy(process.pid),
  });

  const lines = await releaseEndedRun(
    {
      store: {
        ...NO_RUN_HOLDS,
        getWorkflowRun: async () => run,
        listHolds: () => Promise.reject(new Error('holds unreadable')),
      },
    },
    id
  );

  expect(lines).toEqual([expect.stringMatching(/kept its scratch.*holds unreadable/)]);
  expect(existsSync(getRunScratchDir(artifactsDir))).toBe(true);
});

test.each(['real', 'root-link', 'engine-link', 'scratch-link'] as const)(
  'deregisters only real in-tree scratch worktrees (%s)',
  async boundary => {
    const { id, root, artifactsDir } = runStorage();
    const base = trackTempRoot(await realpath(await mkdtemp(join(tmpdir(), 'run-scratch-repo-'))));
    const repo = join(base, 'repo');
    const git = (...args: string[]): Promise<{ stdout: string }> =>
      execFileAsync('git', ['-C', repo, ...args]);
    await mkdir(repo);
    await git('init', '-q');
    await git(
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init'
    );
    const scratch = getRunScratchDir(artifactsDir);
    const outside = join(base, 'outside');
    const actualScratch =
      boundary === 'real'
        ? scratch
        : boundary === 'root-link'
          ? getRunScratchDir(outside)
          : boundary === 'engine-link'
            ? join(outside, 'scratch')
            : outside;
    await mkdir(actualScratch, { recursive: true });
    if (boundary !== 'real') {
      const linkPath =
        boundary === 'root-link'
          ? artifactsDir
          : boundary === 'engine-link'
            ? join(artifactsDir, '.archon')
            : scratch;
      await mkdir(join(linkPath, '..'), { recursive: true });
      await symlink(outside, linkPath, 'junction');
    }
    const inScratch = join(actualScratch, 'lens', 'tree');
    const sibling = join(base, 'sibling');
    await git('worktree', 'add', '-q', '--detach', inScratch);
    await git('worktree', 'add', '-q', '--detach', sibling);
    // A registration whose checkout is gone: `git worktree prune` would drop it.
    const missing = join(base, 'missing');
    await git('worktree', 'add', '-q', '--detach', missing);
    await rm(missing, { recursive: true, force: true });
    // Uncommitted work never keeps a scratch worktree registered.
    await writeFile(join(inScratch, 'dirty.txt'), 'tried a mutation');

    await releaseRunScratch(NO_RUN_HOLDS, {
      id,
      output_root: root,
      working_path: repo,
      metadata: ownedBy(process.pid),
    });

    expect(existsSync(inScratch)).toBe(boundary !== 'real');
    const { stdout } = await git('worktree', 'list', '--porcelain');
    // Git prints forward slashes on Windows; `resolve` returns the platform's spelling.
    const listed = stdout
      .split('\n')
      .filter(line => line.startsWith('worktree '))
      .map(line => resolve(line.slice('worktree '.length).trim()));
    expect(listed.sort()).toEqual(
      (boundary === 'real'
        ? [resolve(repo), resolve(sibling), resolve(missing)]
        : [resolve(repo), resolve(sibling), resolve(missing), resolve(inScratch)]
      ).sort()
    );
    expect(existsSync(join(sibling, '.git'))).toBe(true);
  }
);

test.each(['inside', 'worktree', 'ancestor', 'scratch', 'engine'] as const)(
  'removes tagged %s caches and the scratch worktree, keeping evidence',
  async placement => {
    const { id, root, artifactsDir } = runStorage();
    const repo = trackTempRoot(await realpath(await mkdtemp(join(tmpdir(), 'cache-worktree-'))));
    const git = (...args: string[]): Promise<{ stdout: string }> =>
      execFileAsync('git', ['-C', repo, ...args]);
    await git('init', '-q');
    await git(
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init'
    );
    const scratch = getRunScratchDir(artifactsDir);
    const worktree = join(scratch, 'probe', 'tree');
    await git('worktree', 'add', '-q', '--detach', worktree);
    const cache =
      placement === 'inside'
        ? join(worktree, 'cache')
        : placement === 'worktree'
          ? worktree
          : placement === 'ancestor'
            ? join(scratch, 'probe')
            : placement === 'scratch'
              ? scratch
              : join(artifactsDir, '.archon');
    await tagged(cache);
    await writeFile(join(artifactsDir, 'report.md'), 'evidence');
    await releaseRunScratch(NO_RUN_HOLDS, {
      id,
      output_root: root,
      working_path: repo,
      metadata: ownedBy(process.pid),
    });
    expect(existsSync(cache)).toBe(false);
    expect(existsSync(scratch)).toBe(false);
    expect(existsSync(join(artifactsDir, 'report.md'))).toBe(true);
    const { stdout } = await git('worktree', 'list', '--porcelain', '-z');
    expect(stdout.split('\0').filter(field => field.startsWith('worktree '))).toHaveLength(1);
  }
);

describe('noExecutorCanWrite', () => {
  // Above every platform's pid range, so no process holds it.
  const exited = 2 ** 31 - 1;

  test.each([
    ['this process, not executing it', ownedBy(process.pid), true],
    ['an exited process on this host', ownedBy(exited), true],
    ['a live process on this host', ownedBy(process.ppid), false],
    ['a process on another host', ownedBy(exited, 'other-host'), false],
    ['not recorded', {}, false],
  ] as const)('an owner that is %s: %p', (_case, metadata, proven) => {
    expect(noExecutorCanWrite({ id: crypto.randomUUID(), metadata })).toBe(proven);
  });

  test('this process holds a run until every execution of it has left', () => {
    const run = { id: crypto.randomUUID(), metadata: ownedBy(process.pid) };
    const outer = enterRunExecution(run.id);
    const inner = enterRunExecution(run.id);
    inner();
    expect(noExecutorCanWrite(run)).toBe(false);
    outer();
    expect(noExecutorCanWrite(run)).toBe(true);
  });
});

const signature = 'Signature: 8a477f597d28d172789f06886806bc55';

async function tagged(path: string, content = signature): Promise<void> {
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'CACHEDIR.TAG'), content);
}

test('removes outermost tagged descendants, preserving the root and untagged evidence', async () => {
  const { artifactsDir } = runStorage();
  await tagged(artifactsDir);
  await writeFile(join(artifactsDir, 'report.md'), 'private evidence sentinel');
  const cache = join(artifactsDir, 'spike', 'arbitrary');
  await tagged(cache, signature + 'suffix without newline');
  await tagged(join(cache, 'nested'));
  await tagged(join(artifactsDir, '.hidden', 'cache'));
  await tagged(join(artifactsDir, '.archon', 'cache'));
  await writeFile(join(artifactsDir, '.archon', 'listing.json'), '{}');
  await tagged(join(artifactsDir, 'invalid'), 'invalid');
  await tagged(join(artifactsDir, 'invalid', 'valid-child'));
  const capture = captureLogLines();
  try {
    await removeRunScratch(artifactsDir, { workflowRunId: 'fixture-run' });
    expect(JSON.stringify(capture.lines)).not.toContain('private evidence sentinel');
  } finally {
    capture.restore();
  }
  for (const path of ['spike/arbitrary', '.hidden/cache', '.archon/cache', 'invalid/valid-child']) {
    expect(existsSync(join(artifactsDir, path))).toBe(false);
  }
  for (const path of [
    'CACHEDIR.TAG',
    'report.md',
    '.archon/listing.json',
    'invalid/CACHEDIR.TAG',
  ]) {
    expect(existsSync(join(artifactsDir, path))).toBe(true);
  }
  await removeRunScratch(artifactsDir, {});
});

test.each([
  '',
  'Signature:',
  signature.slice(0, -1),
  signature.toLowerCase(),
  ' ' + signature,
  '\ufeff' + signature,
])('ignores an invalid tag prefix %p', async content => {
  const { artifactsDir } = runStorage();
  const cache = join(artifactsDir, 'cache');
  await tagged(cache, content);
  await removeRunScratch(artifactsDir, {});
  expect(existsSync(join(cache, 'CACHEDIR.TAG'))).toBe(true);
});

test('a tag on the engine directory authorizes its entire subtree', async () => {
  const { artifactsDir } = runStorage();
  await tagged(join(artifactsDir, '.archon'));
  await mkdir(getRunScratchDir(artifactsDir));
  await writeFile(join(artifactsDir, 'report.md'), 'evidence');
  await removeRunScratch(artifactsDir, {});
  expect(existsSync(join(artifactsDir, '.archon'))).toBe(false);
  expect(existsSync(join(artifactsDir, 'report.md'))).toBe(true);
});

test('never follows directory or tag links, including links inside removed caches', async () => {
  const { artifactsDir } = runStorage();
  const outside = trackTempRoot(await mkdtemp(join(tmpdir(), 'cache-outside-')));
  await tagged(outside);
  await tagged(join(artifactsDir, 'cache'));
  await symlink(outside, join(artifactsDir, 'outside-link'), 'junction');
  await symlink(outside, join(artifactsDir, 'cache', 'outside-link'), 'junction');
  await symlink(join(artifactsDir, 'missing'), join(artifactsDir, 'dangling'), 'junction');
  await mkdir(join(artifactsDir, 'linked-tag'));
  await symlink(join(outside, 'CACHEDIR.TAG'), join(artifactsDir, 'linked-tag', 'CACHEDIR.TAG'));
  await mkdir(join(artifactsDir, 'directory-tag', 'CACHEDIR.TAG'), { recursive: true });
  await symlink(artifactsDir, join(artifactsDir, 'cycle'), 'junction');
  await removeRunScratch(artifactsDir, {});
  expect(existsSync(join(artifactsDir, 'cache'))).toBe(false);
  for (const path of [
    'outside-link',
    'linked-tag/CACHEDIR.TAG',
    'directory-tag/CACHEDIR.TAG',
    'cycle',
  ]) {
    expect(existsSync(join(artifactsDir, path))).toBe(true);
  }
  expect((await lstat(join(artifactsDir, 'dangling'))).isSymbolicLink()).toBe(true);
  expect(existsSync(join(outside, 'CACHEDIR.TAG'))).toBe(true);
});

test.each(['root', 'engine', 'scratch'] as const)(
  'does not escape through a %s link during release or direct removal',
  async boundary => {
    const { id, root, artifactsDir } = runStorage();
    const outside = trackTempRoot(await mkdtemp(join(tmpdir(), 'scratch-outside-')));
    const outsideScratch =
      boundary === 'root' ? getRunScratchDir(outside) : join(outside, 'scratch');
    await tagged(outsideScratch);
    const linkPath =
      boundary === 'root'
        ? artifactsDir
        : boundary === 'engine'
          ? join(artifactsDir, '.archon')
          : getRunScratchDir(artifactsDir);
    await mkdir(join(linkPath, '..'), { recursive: true });
    await symlink(outside, linkPath, 'junction');
    await releaseRunScratch(NO_RUN_HOLDS, {
      id,
      output_root: root,
      working_path: outside,
      metadata: ownedBy(process.pid),
    });
    await removeRunScratch(artifactsDir, { envId: 'fixture-container' });
    expect(existsSync(join(outsideScratch, 'CACHEDIR.TAG'))).toBe(true);
  }
);

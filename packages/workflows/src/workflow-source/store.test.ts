/**
 * The shared source store: a run's capture is stored once per content key, and the run's
 * own source path is a link to it.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { BUNDLED_VERSION } from '@archon/paths/bundled-build';
import { trackTempRoots } from '@archon/paths/test-utils';
import { restoreWrite } from '@archon/paths/writable-tree';
import type { WorkflowSourceConfig } from '../schemas/workflow-run';
import { WorkflowSourceGoneError, WorkflowSourceIntegrityError } from './integrity';
import { loadWorkflowSource } from './load';
import * as manifestModule from './manifest';
import { digestEntries, foldDigest, writeManifest, type WorkflowSourceManifest } from './manifest';
import { readManifest as readManifestBeforeStore } from './__fixtures__/manifest-before-store';
import {
  assertRecordedEntry,
  publishCapture,
  unreferencedEntries,
  withdrawUnreferencedEntries,
} from './store';

const trackTempRoot = trackTempRoots();
const CONFIG: WorkflowSourceConfig = { load_default_workflows: true, load_default_commands: true };

interface SourceProject {
  readonly root: string;
  readonly storeDir: string;
  readonly runsDir: string;
}

async function projectSource(): Promise<SourceProject> {
  const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-source-store-')));
  return {
    root,
    storeDir: join(root, 'workflow-source', 'store'),
    runsDir: join(root, 'workflow-source', 'runs'),
  };
}

interface Staged {
  /** Files by capture-relative path. */
  files?: Record<string, string>;
  config?: WorkflowSourceConfig;
  manifest?: Partial<WorkflowSourceManifest>;
  /** Permission bits by file. */
  modes?: Record<string, number>;
  /** Directories to create empty. */
  emptyDirs?: string[];
  /** Permission bits by directory, set after the files are written. */
  dirModes?: Record<string, number>;
}

const PACK = { 'project/.archon/workflows/flow.yaml': 'name: flow\n' };

/** A staged capture, with a manifest whose digest covers its files. */
async function stage(
  at: SourceProject,
  name: string,
  shape: Staged = {}
): Promise<{ staging: string; manifest: WorkflowSourceManifest }> {
  const staging = join(at.root, 'staged-source', name);
  const files = shape.files ?? PACK;
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(join(staging, rel, '..'), { recursive: true });
    await writeFile(join(staging, rel), content);
  }
  for (const [rel, mode] of Object.entries(shape.modes ?? {}))
    await chmod(join(staging, rel), mode);
  for (const rel of shape.emptyDirs ?? []) await mkdir(join(staging, rel), { recursive: true });
  for (const [rel, mode] of Object.entries(shape.dirModes ?? {}))
    await chmod(join(staging, rel), mode);
  const manifest = {
    version: 1,
    engine_version: BUNDLED_VERSION,
    origin: '/authoring',
    captured_at: new Date().toISOString(),
    digest: foldDigest(await digestEntries(staging)),
    file_count: Object.keys(files).length,
    byte_count: 0,
    scopes: ['project'],
    source_config: shape.config ?? CONFIG,
    ...shape.manifest,
  } as WorkflowSourceManifest;
  await writeManifest(staging, manifest);
  return { staging, manifest };
}

async function publish(
  at: SourceProject,
  runId: string,
  shape: Staged = {}
): Promise<{ runRoot: string; manifest: WorkflowSourceManifest; key: string }> {
  const { staging, manifest } = await stage(at, runId, shape);
  const runRoot = join(at.runsDir, runId);
  const key = await publishCapture({ staging, runRoot });
  return { runRoot, manifest, key };
}

const entries = async (at: SourceProject): Promise<string[]> =>
  (await readdir(at.storeDir)).filter(name => /^[0-9a-f]{64}$/.test(name));

describe('publishCapture', () => {
  test('ten runs of unchanged source share one entry; a change adds one more', async () => {
    const at = await projectSource();
    for (let i = 0; i < 10; i++) {
      const { runRoot, manifest, key } = await publish(at, `run-${String(i)}`);
      expect((await lstat(runRoot)).isSymbolicLink()).toBe(true);
      await loadWorkflowSource(runRoot, manifest.digest, CONFIG, key);
    }
    expect(await entries(at)).toHaveLength(1);
    expect(await readdir(at.runsDir)).toHaveLength(10);
    expect(await readdir(join(at.root, 'staged-source'))).toHaveLength(0);

    // The same file, edited in place to bytes of the same length: only the digest differs.
    const changed = await publish(at, 'run-changed', {
      files: { 'project/.archon/workflows/flow.yaml': 'name: flox\n' },
    });
    expect(await entries(at)).toHaveLength(2);
    const read = (run: string) =>
      readFile(join(at.runsDir, run, 'project/.archon/workflows/flow.yaml'), 'utf-8');
    expect(await read('run-0')).toBe('name: flow\n');
    expect(await read('run-changed')).toBe('name: flox\n');
    await loadWorkflowSource(changed.runRoot, changed.manifest.digest, CONFIG, changed.key);
  });

  test('a capture from another checkout or another Archon shares the entry', async () => {
    const at = await projectSource();
    const first = await publish(at, 'run-a');
    const second = await publish(at, 'run-b', {
      manifest: { origin: '/another/worktree', engine_version: 'another-build' },
    });
    expect(second.key).toBe(first.key);
    expect(await entries(at)).toHaveLength(1);
  });

  const separateEntry = async (_name: string, shape: Staged) => {
    const at = await projectSource();
    const plain = await publish(at, 'run-a');
    const other = await publish(at, 'run-b', shape);
    expect(other.manifest.digest).toBe(plain.manifest.digest);
    expect(other.key).not.toBe(plain.key);
    expect(await entries(at)).toHaveLength(2);
    await loadWorkflowSource(other.runRoot, other.manifest.digest, other.manifest.source_config);
  };
  test.each<[string, Staged]>([
    ['different settings', { config: { ...CONFIG, env_var_names: ['TOKEN'] } }],
    ['an empty directory', { emptyDirs: ['project/.archon/scripts'] }],
  ])('the same bytes with %s are a separate entry', separateEntry);

  // Windows has no POSIX permission bits: its modes reflect only the read-only flag, so the
  // permission cases run on POSIX hosts only.
  const posixOnly = process.platform === 'win32';
  test.skipIf(posixOnly).each<[string, Staged]>([
    ['other permission bits', { modes: { 'project/.archon/workflows/flow.yaml': 0o645 } }],
    ['a directory with other search permissions', { dirModes: { 'project/.archon': 0o711 } }],
  ])('the same bytes with %s are a separate entry', separateEntry);

  test.skipIf(posixOnly)(
    'captures differing only in which permission bits are set are separate entries',
    async () => {
      const at = await projectSource();
      const flow = 'project/.archon/workflows/flow.yaml';
      const a = await publish(at, 'run-a', { modes: { [flow]: 0o645 } });
      const b = await publish(at, 'run-b', { modes: { [flow]: 0o755 } });
      expect(b.key).not.toBe(a.key);
      // Sealed: the write bits are gone, the rest are as captured.
      expect((await fsp.stat(join(a.runRoot, flow))).mode & 0o777).toBe(0o445);
      expect((await fsp.stat(join(b.runRoot, flow))).mode & 0o777).toBe(0o555);
    }
  );

  test('two publishes of one key at once leave one entry both runs read', async () => {
    const at = await projectSource();
    const a = await stage(at, 'run-a');
    const b = await stage(at, 'run-b');
    await Promise.all([
      publishCapture({
        staging: a.staging,
        runRoot: join(at.runsDir, 'run-a'),
      }),
      publishCapture({
        staging: b.staging,
        runRoot: join(at.runsDir, 'run-b'),
      }),
    ]);
    expect(await entries(at)).toHaveLength(1);
    await loadWorkflowSource(join(at.runsDir, 'run-a'), a.manifest.digest, CONFIG);
    await loadWorkflowSource(join(at.runsDir, 'run-b'), b.manifest.digest, CONFIG);
  });

  test('an existing entry is verified without holding the store lock', async () => {
    const at = await projectSource();
    const first = await publish(at, 'run-a');
    const { staging } = await stage(at, 'run-b');
    const digest = manifestModule.digestEntries;
    const lockedAtVerification: boolean[] = [];
    const watched = spyOn(manifestModule, 'digestEntries').mockImplementation(async root => {
      if (root === join(at.storeDir, first.key))
        lockedAtVerification.push((await readdir(at.storeDir)).includes('lock'));
      return digest(root);
    });
    try {
      await publishCapture({ staging, runRoot: join(at.runsDir, 'run-b') });
    } finally {
      watched.mockRestore();
    }
    expect(lockedAtVerification).toContain(false);
    expect(lockedAtVerification).not.toContain(true);
  });

  /** The filesystem functions `run` calls, in order, while `lock` exists. */
  async function callsUnderLock(lock: string, run: () => Promise<unknown>): Promise<string[]> {
    const calls: string[] = [];
    const exists = fs.existsSync;
    const spies: { mockRestore(): void }[] = [];
    // Every function of both modules, so a new kind of call under the lock is counted too.
    for (const module of [fs, fsp] as unknown as Record<string, unknown>[]) {
      for (const [name, real] of Object.entries(module)) {
        if (typeof real !== 'function' || !/^[a-z]/.test(name)) continue;
        const spy = spyOn(module as Record<string, (...args: unknown[]) => unknown>, name);
        spies.push(
          spy.mockImplementation((...args) => {
            if (exists(lock)) calls.push(name);
            return Reflect.apply(real, module, args);
          })
        );
      }
    }
    try {
      await run();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    return calls;
  }

  test('a start does the same work under the store lock for a small and a large source', async () => {
    const at = await projectSource();
    const files = Object.fromEntries(
      Array.from({ length: 32 }, (_, i) => [`project/${String(i % 4)}/${String(i)}.md`, 'x'])
    );
    const calls: string[][] = [];
    for (const [name, shape] of [
      ['small', {}],
      ['large', { files }],
    ] as const) {
      await publish(at, `${name}-first`, shape);
      const { staging } = await stage(at, `${name}-again`, shape);
      const runRoot = join(at.runsDir, `${name}-again`);
      calls.push(
        await callsUnderLock(join(at.storeDir, 'lock'), () => publishCapture({ staging, runRoot }))
      );
    }
    const [small, large] = calls;
    // The link is made under the lock, so the calls there were seen.
    expect(small).toContain('symlinkSync');
    expect(large).toEqual(small);
  });

  const FLOW = 'project/.archon/workflows/flow.yaml';

  /** Change one file of a stored entry. The change is deliberate: lift the seal first. */
  async function changeEntry(entry: string, change: 'edit' | 'delete manifest'): Promise<void> {
    await restoreWrite(entry);
    if (change === 'edit') await writeFile(join(entry, FLOW), 'name: changed\n');
    else await rm(join(entry, 'manifest.json'));
  }

  test.each(['edit', 'delete manifest'] as const)(
    'a new run of the same source replaces a changed entry (%s), and older runs read it again',
    async change => {
      const at = await projectSource();
      const first = await publish(at, 'run-a');
      const entry = join(at.storeDir, first.key);
      await changeEntry(entry, change);
      const { ino } = await lstat(entry);

      const second = await publish(at, 'run-b');

      expect(second.key).toBe(first.key);
      for (const run of [first, second]) {
        await assertRecordedEntry(run.runRoot, run.key);
        await loadWorkflowSource(run.runRoot, run.manifest.digest, CONFIG, run.key);
        expect(await readFile(join(run.runRoot, FLOW), 'utf-8')).toBe('name: flow\n');
      }
      // A running container is mounted on this directory: another one in its place would leave
      // the container on the changed files while the checks on the host pass.
      expect((await lstat(entry)).ino).toBe(ino);
      expect(await readdir(at.storeDir)).toEqual([first.key]);
      expect(await readdir(join(at.root, 'staged-source'))).toEqual([]);
    }
  );

  test('several publishes at once on a changed entry all succeed and leave one entry', async () => {
    const at = await projectSource();
    const first = await publish(at, 'run-a');
    await changeEntry(join(at.storeDir, first.key), 'edit');
    const runs = await Promise.all(
      Array.from({ length: 5 }, (_, i) => publish(at, `run-${String(i)}`))
    );
    for (const run of [first, ...runs])
      await loadWorkflowSource(run.runRoot, run.manifest.digest, CONFIG, first.key);
    expect(await readdir(at.storeDir)).toEqual([first.key]);
  });

  test.each(['out of', 'into'] as const)(
    'a replacement that fails on a move %s the entry refuses the run and leaves the entry as it was',
    async direction => {
      const at = await projectSource();
      const first = await publish(at, 'run-a');
      const entry = join(at.storeDir, first.key);
      await changeEntry(entry, 'edit');
      const held = async () => ({
        files: await digestEntries(entry),
        shape: await manifestModule.entryKey(entry, first.manifest),
        manifest: (await lstat(join(entry, 'manifest.json'))).ino,
      });
      const found = await held();
      const { staging } = await stage(at, 'run-b');

      const rename = fs.renameSync;
      let failed = false;
      const failing = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        // The manifest moves in last, so a failure there has every other move to undo.
        const fails =
          direction === 'out of'
            ? from === join(entry, 'project')
            : to === join(entry, 'manifest.json');
        if (fails && !failed) {
          failed = true;
          // Not a sharing error, which the move would retry on Windows.
          throw Object.assign(new Error('EIO'), { code: 'EIO', syscall: 'rename' });
        }
        rename(from, to);
      });
      let refused: unknown;
      try {
        refused = await publishCapture({ staging, runRoot: join(at.runsDir, 'run-b') }).catch(
          (error: unknown) => error
        );
      } finally {
        failing.mockRestore();
      }

      expect(refused).toBeInstanceOf(WorkflowSourceIntegrityError);
      expect((refused as WorkflowSourceIntegrityError).path).toBe(entry);
      expect(await held()).toEqual(found);
      expect(await readdir(at.runsDir)).toEqual(['run-a']);
      // The caller owns a failed publication's staging; a plain remove takes it.
      await rm(staging, { recursive: true });
    }
  );

  test('a disk error while verifying refuses the run and does not replace the entry', async () => {
    const at = await projectSource();
    const first = await publish(at, 'run-a');
    const entry = join(at.storeDir, first.key);
    const { ino } = await lstat(join(entry, 'manifest.json'));
    const { staging } = await stage(at, 'run-b');
    const failing = spyOn(manifestModule, 'digestEntries').mockRejectedValue(
      Object.assign(new Error('EIO'), { code: 'EIO', syscall: 'read' })
    );
    try {
      await expect(
        publishCapture({ staging, runRoot: join(at.runsDir, 'run-b') })
      ).rejects.toMatchObject({ code: 'EIO' });
    } finally {
      failing.mockRestore();
    }
    expect((await lstat(join(entry, 'manifest.json'))).ino).toBe(ino);
  });

  const runsAsRoot = process.getuid?.() === 0;
  test.skipIf(runsAsRoot)(
    "a write through one run's link is refused, and another run on the same entry still verifies",
    async () => {
      const at = await projectSource();
      const a = await publish(at, 'run-a');
      const b = await publish(at, 'run-b');
      expect(b.key).toBe(a.key);
      const refused = { code: expect.stringMatching(/^(EACCES|EPERM)$/) };
      await expect(
        writeFile(join(a.runRoot, 'project/.archon/workflows/flow.yaml'), 'name: changed\n')
      ).rejects.toMatchObject(refused);
      // A read-only directory on Windows still accepts a new file.
      if (process.platform !== 'win32') {
        await expect(
          mkdir(join(a.runRoot, 'project/.archon/workflows/__pycache__'))
        ).rejects.toMatchObject(refused);
        await expect(writeFile(join(a.runRoot, 'stray.txt'), 'x')).rejects.toMatchObject(refused);
      }
      await loadWorkflowSource(b.runRoot, b.manifest.digest, CONFIG, b.key);
      const c = await publish(at, 'run-c');
      expect(c.key).toBe(a.key);
    }
  );

  test.skipIf(posixOnly)('a keyed load refuses an entry whose layout changed', async () => {
    const at = await projectSource();
    const run = await publish(at, 'run-a', {
      modes: { 'project/.archon/workflows/flow.yaml': 0o755 },
      emptyDirs: ['project/.archon/scripts'],
    });
    await chmod(join(at.storeDir, run.key, 'project/.archon/workflows/flow.yaml'), 0o644);
    await expect(
      loadWorkflowSource(run.runRoot, run.manifest.digest, CONFIG, run.key)
    ).rejects.toBeInstanceOf(WorkflowSourceIntegrityError);
  });

  test('publishes through a runs directory relocated by a link', async () => {
    const at = await projectSource();
    const elsewhere = join(at.root, 'elsewhere', 'runs');
    await mkdir(elsewhere, { recursive: true });
    await mkdir(join(at.root, 'workflow-source'), { recursive: true });
    await symlink(elsewhere, at.runsDir, process.platform === 'win32' ? 'junction' : 'dir');
    const run = await publish(at, 'run-a');
    await loadWorkflowSource(run.runRoot, run.manifest.digest, CONFIG, run.key);
  });

  // The key a build before #6555 recorded for this capture. A recorded key names an entry on
  // disk, so a change to how keys are computed must not move it.
  const RECORDED_KEY = 'a1446783124350e82af57178aa50e4eac90edbb77426ef21a03ba1e660248ab0';
  test.skipIf(posixOnly)(
    'an entry an earlier build stored writable keeps its key; the same source now gets a sealed entry beside it',
    async () => {
      const at = await projectSource();
      const flow = 'project/.archon/workflows/flow.yaml';
      const dirs = ['project', 'project/.archon', 'project/.archon/workflows'];
      const shape: Staged = {
        modes: { [flow]: 0o644 },
        dirModes: Object.fromEntries(dirs.map(dir => [dir, 0o755])),
      };
      // Store it as that build did: the writable staging tree moved into place unchanged.
      const { staging, manifest } = await stage(at, 'run-old', shape);
      await chmod(join(staging, 'manifest.json'), 0o644);
      const oldEntry = join(at.storeDir, RECORDED_KEY);
      await mkdir(at.storeDir, { recursive: true });
      await mkdir(at.runsDir, { recursive: true });
      await fsp.rename(staging, oldEntry);
      const oldRun = join(at.runsDir, 'run-old');
      await symlink(oldEntry, oldRun, 'dir');
      await loadWorkflowSource(oldRun, manifest.digest, CONFIG, RECORDED_KEY);

      const sealed = await publish(at, 'run-new', shape);
      expect(sealed.key).not.toBe(RECORDED_KEY);
      expect((await entries(at)).sort()).toEqual([RECORDED_KEY, sealed.key].sort());
      await loadWorkflowSource(oldRun, manifest.digest, CONFIG, RECORDED_KEY);
    }
  );

  test('an older Archon reads a published capture through the run link', async () => {
    const at = await projectSource();
    const { runRoot, manifest } = await publish(at, 'run-a');
    expect((await readManifestBeforeStore(runRoot)).digest).toBe(manifest.digest);
  });
});

describe('one manifest read keys and verifies a capture', () => {
  /**
   * Rewrite a key-bearing manifest field on disk right after the operation's first read of
   * it. A key taken from a second read would then disagree with the manifest whose digest
   * and settings the operation checked.
   */
  const rewriteAfterFirstRead = () => {
    const read = manifestModule.readManifest;
    return spyOn(manifestModule, 'readManifest').mockImplementationOnce(async root => {
      const manifest = await read(root);
      // A published manifest is sealed: lift its write bit for the rewrite, then put the
      // mode back so the tree shape the key reads is unchanged.
      const file = join(root, 'manifest.json');
      const { mode } = await fsp.stat(file);
      await chmod(file, mode | 0o200);
      await writeManifest(root, {
        ...manifest,
        source_config: { ...CONFIG, env_var_names: ['TOKEN'] },
      });
      await chmod(file, mode);
      return manifest;
    });
  };

  test('publication keys the manifest it read', async () => {
    const at = await projectSource();
    const first = await publish(at, 'run-a');
    const rewrite = rewriteAfterFirstRead();
    let second: Awaited<ReturnType<typeof publish>>;
    try {
      second = await publish(at, 'run-b');
    } finally {
      rewrite.mockRestore();
    }
    expect(second.key).toBe(first.key);
    expect(await entries(at)).toHaveLength(1);
  });

  test('a keyed load keys the manifest it read', async () => {
    const at = await projectSource();
    const run = await publish(at, 'run-a');
    const rewrite = rewriteAfterFirstRead();
    try {
      await loadWorkflowSource(run.runRoot, run.manifest.digest, CONFIG, run.key);
    } finally {
      rewrite.mockRestore();
    }
  });
});

describe('assertRecordedEntry', () => {
  test('accepts the run link to the entry its key names', async () => {
    const at = await projectSource();
    const run = await publish(at, 'run-a');
    await assertRecordedEntry(run.runRoot, run.key);
  });

  test('refuses a run path that links to another entry', async () => {
    const at = await projectSource();
    const first = await publish(at, 'run-a');
    const other = await publish(at, 'run-b', { files: { 'project/other.md': 'y' } });
    await expect(assertRecordedEntry(other.runRoot, first.key)).rejects.toBeInstanceOf(
      WorkflowSourceIntegrityError
    );
  });

  test('does not recreate a lost link', async () => {
    const at = await projectSource();
    const run = await publish(at, 'run-a');
    await rm(run.runRoot, { recursive: true, force: true });
    await expect(assertRecordedEntry(run.runRoot, run.key)).rejects.toBeInstanceOf(
      WorkflowSourceGoneError
    );
    expect(await readdir(at.runsDir)).toEqual([]);
    // Removing the link left the sealed entry whole.
    await loadWorkflowSource(join(at.storeDir, run.key), run.manifest.digest, CONFIG, run.key);
  });

  test('a missing entry is gone, though a same-named copy outside the store remains', async () => {
    const at = await projectSource();
    const run = await publish(at, 'run-a');
    const backup = join(at.root, 'backup', run.key);
    await mkdir(join(at.root, 'backup'), { recursive: true });
    // A sealed directory cannot move to another parent; lift the seal to stage the copy.
    await restoreWrite(join(at.storeDir, run.key));
    await fsp.rename(join(at.storeDir, run.key), backup);
    await rm(run.runRoot, { recursive: true, force: true });
    await symlink(backup, run.runRoot, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(assertRecordedEntry(run.runRoot, run.key)).rejects.toBeInstanceOf(
      WorkflowSourceGoneError
    );
  });

  test('refuses a same-named copy outside the store while the entry is still there', async () => {
    const at = await projectSource();
    const run = await publish(at, 'run-a');
    const copy = join(at.root, 'backup', run.key);
    // A copy, so the entry stays in the store and only the link's target differs.
    await fsp.cp(join(at.storeDir, run.key), copy, { recursive: true });
    await rm(run.runRoot, { recursive: true, force: true });
    await symlink(copy, run.runRoot, process.platform === 'win32' ? 'junction' : 'dir');
    const refused = await assertRecordedEntry(run.runRoot, run.key).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(WorkflowSourceIntegrityError);
    expect(refused).not.toBeInstanceOf(WorkflowSourceGoneError);
  });

  test('a link at the store key is not the entry, for resume or publication', async () => {
    const at = await projectSource();
    const run = await publish(at, 'run-a');
    const backup = join(at.root, 'backup', run.key);
    await mkdir(join(at.root, 'backup'), { recursive: true });
    await restoreWrite(join(at.storeDir, run.key));
    await fsp.rename(join(at.storeDir, run.key), backup);
    await symlink(
      backup,
      join(at.storeDir, run.key),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    await expect(assertRecordedEntry(run.runRoot, run.key)).rejects.toBeInstanceOf(
      WorkflowSourceIntegrityError
    );
    await expect(publish(at, 'run-b')).rejects.toBeInstanceOf(WorkflowSourceIntegrityError);
  });
});

describe('withdrawUnreferencedEntries', () => {
  test('withdraws only entries no run links to, fresh ones included', async () => {
    const at = await projectSource();
    const kept = await publish(at, 'run-a');
    const freed = await publish(at, 'run-b', { files: { 'project/other.md': 'y' } });
    await rm(freed.runRoot, { recursive: true, force: true });

    const withdrawn = await withdrawUnreferencedEntries(at);
    expect(withdrawn).toHaveLength(1);
    expect(await entries(at)).toEqual([kept.key]);
    await loadWorkflowSource(kept.runRoot, kept.manifest.digest, CONFIG);
    // Withdrawal gives write back, so a plain remove takes the sealed entry.
    for (const path of withdrawn) await rm(path, { recursive: true });
    expect(await readdir(at.storeDir)).toEqual([kept.key]);
  });

  test('a sweep during a publication keeps the entry the publication chose', async () => {
    const at = await projectSource();
    const old = await publish(at, 'run-old');
    await rm(old.runRoot, { recursive: true, force: true });
    // Sweep the store while the real publication verifies the existing entry it chose.
    const entry = join(at.storeDir, old.key);
    const digest = manifestModule.digestEntries;
    let sweep: Promise<string[]> | undefined;
    const paused = spyOn(manifestModule, 'digestEntries').mockImplementation(async root => {
      if (root === entry) await (sweep ??= withdrawUnreferencedEntries(at));
      return digest(root);
    });
    let run: Awaited<ReturnType<typeof publish>>;
    try {
      run = await publish(at, 'run-new');
    } finally {
      paused.mockRestore();
    }
    expect(await sweep).toEqual([]);
    await loadWorkflowSource(run.runRoot, run.manifest.digest, CONFIG, run.key);
  });

  test("a publication during the sweep's link read does not wait for it, and keeps its entry", async () => {
    const at = await projectSource();
    const used = await publish(at, 'run-used');
    const chosen = { files: { 'project/chosen.md': 'x' } };
    for (const [run, shape] of [
      ['run-x', chosen],
      ['run-y', { files: { 'project/unused.md': 'y' } }],
    ] as const)
      await rm((await publish(at, run, shape)).runRoot, { recursive: true, force: true });
    const kind = process.platform === 'win32' ? 'junction' : 'dir';
    for (let i = 0; i < 200; i++)
      await symlink(join(at.storeDir, used.key), join(at.runsDir, `run-many-${String(i)}`), kind);

    // The runs directory is already listed when the first link is read, so this sweep never
    // sees the links published here. A sweep holding the lock would refuse them.
    const read = fsp.readlink;
    const published: Awaited<ReturnType<typeof publish>>[] = [];
    let reads = 0;
    let readsUnderLock = 0;
    const paused = spyOn(fsp, 'readlink').mockImplementation((async (path: string) => {
      if ((await readdir(at.storeDir)).includes('lock')) readsUnderLock++;
      if (reads++ === 0) {
        published.push(await publish(at, 'run-existing-entry', chosen));
        published.push(await publish(at, 'run-new-entry', { files: { 'project/new.md': 'z' } }));
      }
      return read(path);
    }) as typeof fsp.readlink);
    let withdrawn: string[];
    try {
      withdrawn = await withdrawUnreferencedEntries(at);
    } finally {
      paused.mockRestore();
    }
    expect(reads).toBe(201);
    expect(readsUnderLock).toBe(0);
    expect(withdrawn).toHaveLength(1);
    expect((await entries(at)).sort()).toEqual([used.key, ...published.map(run => run.key)].sort());
    for (const run of published)
      await loadWorkflowSource(run.runRoot, run.manifest.digest, CONFIG, run.key);
  });

  test('a run path linked again during the sweep keeps its new entry', async () => {
    const at = await projectSource();
    const other = { files: { 'project/other.md': 'y' } };
    await publish(at, 'run-a');
    const freed = await publish(at, 'run-b', other);
    await rm(freed.runRoot, { recursive: true, force: true });

    const read = fsp.readlink;
    let again: Awaited<ReturnType<typeof publish>> | undefined;
    const paused = spyOn(fsp, 'readlink').mockImplementationOnce((async (path: string) => {
      const target = await read(path);
      again = await publish(at, 'run-a', other);
      return target;
    }) as typeof fsp.readlink);
    try {
      expect(await withdrawUnreferencedEntries(at)).toEqual([]);
    } finally {
      paused.mockRestore();
    }
    expect(again?.key).toBe(freed.key);
    await loadWorkflowSource(join(at.runsDir, 'run-a'), freed.manifest.digest, CONFIG, freed.key);
  });

  test('two sweeps at once both finish', async () => {
    const at = await projectSource();
    const freed = await publish(at, 'run-a');
    await rm(freed.runRoot, { recursive: true, force: true });
    await Promise.all([withdrawUnreferencedEntries(at), withdrawUnreferencedEntries(at)]);
    expect(await entries(at)).toEqual([]);
  });

  test('removes nothing when the run links cannot be read', async () => {
    // A relocated runs directory whose volume is offline: the link inventory is unknown, not
    // empty, so no entry is called unused. Once the volume is back, the run still reads.
    const at = await projectSource();
    const volume = join(at.root, 'volume', 'runs');
    await mkdir(volume, { recursive: true });
    await mkdir(join(at.root, 'workflow-source'), { recursive: true });
    const link = process.platform === 'win32' ? 'junction' : 'dir';
    await symlink(volume, at.runsDir, link);
    const run = await publish(at, 'run-a');
    await fsp.rename(join(at.root, 'volume'), join(at.root, 'offline'));

    await expect(unreferencedEntries(at)).rejects.toThrow(at.runsDir);
    await expect(withdrawUnreferencedEntries(at)).rejects.toThrow(at.runsDir);
    expect(await entries(at)).toEqual([run.key]);

    await fsp.rename(join(at.root, 'offline'), join(at.root, 'volume'));
    await assertRecordedEntry(run.runRoot, run.key);
    await loadWorkflowSource(run.runRoot, run.manifest.digest, CONFIG, run.key);
  });

  test('lists and returns an entry a reclamation withdrew but did not remove', async () => {
    const at = await projectSource();
    await publish(at, 'run-a');
    const leftover = join(at.storeDir, '.removing-interrupted');
    await mkdir(leftover, { recursive: true });
    expect(await unreferencedEntries(at)).toEqual([leftover]);
    expect(await withdrawUnreferencedEntries(at)).toEqual([leftover]);
  });

  test('a listing ignores the links it is told will go', async () => {
    const at = await projectSource();
    const run = await publish(at, 'run-a');
    expect(await unreferencedEntries(at)).toEqual([]);
    expect(await unreferencedEntries({ ...at, ignoring: new Set([run.runRoot]) })).toEqual([
      join(at.storeDir, run.key),
    ]);
  });
});

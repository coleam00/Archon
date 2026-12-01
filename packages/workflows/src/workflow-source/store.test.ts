/**
 * The shared source store: a run's capture is stored once per content key, and the run's
 * own source path is a link to it.
 */
import { describe, expect, test } from 'bun:test';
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
import { withFileStoreLock } from '../file-store/lock';
import type { WorkflowSourceConfig } from '../schemas/workflow-run';
import { WorkflowSourceIntegrityError } from './integrity';
import { loadWorkflowSource } from './load';
import { digestEntries, foldDigest, writeManifest, type WorkflowSourceManifest } from './manifest';
import {
  assertSourceEntry,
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
  /** Files to mark executable. */
  executable?: string[];
  /** Directories to create empty. */
  emptyDirs?: string[];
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
  for (const rel of shape.executable ?? []) await chmod(join(staging, rel), 0o755);
  for (const rel of shape.emptyDirs ?? []) await mkdir(join(staging, rel), { recursive: true });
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
  const key = await publishCapture({ staging, runRoot, storeDir: at.storeDir });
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
      await assertSourceEntry(runRoot, key);
      await loadWorkflowSource(runRoot, manifest.digest, CONFIG);
    }
    expect(await entries(at)).toHaveLength(1);
    expect(await readdir(at.runsDir)).toHaveLength(10);
    expect(await readdir(join(at.root, 'staged-source'))).toHaveLength(0);

    await publish(at, 'run-changed', { files: { ...PACK, 'project/extra.md': 'x' } });
    expect(await entries(at)).toHaveLength(2);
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

  test.each<[string, Staged]>([
    ['different settings', { config: { ...CONFIG, env_var_names: ['TOKEN'] } }],
    ['an executable file', { executable: ['project/.archon/workflows/flow.yaml'] }],
    ['an empty directory', { emptyDirs: ['project/.archon/scripts'] }],
  ])('the same bytes with %s are a separate entry', async (_name, shape) => {
    const at = await projectSource();
    const plain = await publish(at, 'run-a');
    const other = await publish(at, 'run-b', shape);
    expect(other.manifest.digest).toBe(plain.manifest.digest);
    expect(other.key).not.toBe(plain.key);
    expect(await entries(at)).toHaveLength(2);
    await loadWorkflowSource(other.runRoot, other.manifest.digest, other.manifest.source_config);
  });

  test('two publishes of one key at once leave one entry both runs read', async () => {
    const at = await projectSource();
    const a = await stage(at, 'run-a');
    const b = await stage(at, 'run-b');
    await Promise.all([
      publishCapture({
        staging: a.staging,
        runRoot: join(at.runsDir, 'run-a'),
        storeDir: at.storeDir,
      }),
      publishCapture({
        staging: b.staging,
        runRoot: join(at.runsDir, 'run-b'),
        storeDir: at.storeDir,
      }),
    ]);
    expect(await entries(at)).toHaveLength(1);
    await loadWorkflowSource(join(at.runsDir, 'run-a'), a.manifest.digest, CONFIG);
    await loadWorkflowSource(join(at.runsDir, 'run-b'), b.manifest.digest, CONFIG);
  });

  test('a damaged entry is reused as it is, and its runs refuse it', async () => {
    const at = await projectSource();
    const first = await publish(at, 'run-a');
    await writeFile(join(at.storeDir, first.key, 'project/.archon/workflows/flow.yaml'), 'x');
    const second = await publish(at, 'run-b');
    expect(second.key).toBe(first.key);
    await expect(
      loadWorkflowSource(second.runRoot, second.manifest.digest, CONFIG)
    ).rejects.toBeInstanceOf(WorkflowSourceIntegrityError);
  });

  test('writes a manifest an older Archon reads', async () => {
    // The manifest contract of the build before the shared store: versions 1 and 2, with
    // these keys. An older binary resumes a shared capture by reading it through the link.
    const olderKeys = new Set([
      'version',
      'engine_version',
      'origin',
      'captured_at',
      'digest',
      'file_count',
      'byte_count',
      'scopes',
      'source_config',
      'workflow_name',
      'unavailable_installed_workflows',
      'installed_plugins',
    ]);
    const at = await projectSource();
    const { runRoot, manifest } = await publish(at, 'run-a');
    const written = JSON.parse(await readFile(join(runRoot, 'manifest.json'), 'utf-8')) as Record<
      string,
      unknown
    >;
    expect([1, 2]).toContain(written.version as number);
    expect(Object.keys(written).filter(key => !olderKeys.has(key))).toEqual([]);
    await loadWorkflowSource(runRoot, manifest.digest, CONFIG);
  });
});

describe('assertSourceEntry', () => {
  test('refuses a run path that links to another entry', async () => {
    const at = await projectSource();
    const first = await publish(at, 'run-a');
    const other = await publish(at, 'run-b', { files: { 'project/other.md': 'y' } });
    await expect(assertSourceEntry(other.runRoot, first.key)).rejects.toBeInstanceOf(
      WorkflowSourceIntegrityError
    );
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
  });

  test('waits for a publication holding the store, and keeps the entry it linked', async () => {
    const at = await projectSource();
    const old = await publish(at, 'run-old');
    await rm(old.runRoot, { recursive: true, force: true });
    const reused = join(at.runsDir, 'run-new');
    let withdrawal: Promise<string[]> | undefined;
    await withFileStoreLock(at.storeDir, async () => {
      // A publication holds the store and is about to link the unreferenced entry. A sweep
      // that did not wait would withdraw it first and strand the new run.
      withdrawal = withdrawUnreferencedEntries(at);
      await Bun.sleep(50);
      await symlink(
        join('..', 'store', old.key),
        reused,
        process.platform === 'win32' ? 'junction' : 'dir'
      );
    });
    expect(await withdrawal).toEqual([]);
    await loadWorkflowSource(reused, old.manifest.digest, CONFIG);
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

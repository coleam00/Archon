/**
 * The shared source store: a run's capture is stored once per content key, and the run's
 * own source path is a link to it.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { BUNDLED_VERSION } from '@archon/paths/bundled-build';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { WorkflowSourceConfig } from '../schemas/workflow-run';
import { WorkflowSourceIntegrityError } from './integrity';
import { loadWorkflowSource } from './load';
import * as log from './log';
import {
  digestEntries,
  entryKey,
  foldDigest,
  workflowSourceManifestSchema,
  writeManifest,
  type WorkflowSourceManifest,
} from './manifest';
import { publishCapture } from './store';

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

/** A staged capture of `files`, with a manifest whose digest covers them. */
async function stage(
  at: SourceProject,
  name: string,
  files: Record<string, string>,
  config: WorkflowSourceConfig = CONFIG
): Promise<{ staging: string; manifest: WorkflowSourceManifest }> {
  const staging = join(at.root, 'staged-source', name);
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(join(staging, rel, '..'), { recursive: true });
    await writeFile(join(staging, rel), content);
  }
  const manifest: WorkflowSourceManifest = {
    version: 1,
    engine_version: BUNDLED_VERSION,
    origin: '/authoring',
    captured_at: new Date().toISOString(),
    digest: foldDigest(await digestEntries(staging)),
    file_count: Object.keys(files).length,
    byte_count: 0,
    scopes: ['project'],
    source_config: config,
  };
  await writeManifest(staging, manifest);
  return { staging, manifest };
}

async function publish(
  at: SourceProject,
  runId: string,
  files: Record<string, string>,
  config: WorkflowSourceConfig = CONFIG
): Promise<{ runRoot: string; manifest: WorkflowSourceManifest }> {
  const { staging, manifest } = await stage(at, runId, files, config);
  const runRoot = join(at.runsDir, runId);
  await publishCapture({ staging, runRoot, storeDir: at.storeDir });
  return { runRoot, manifest };
}

const PACK = { 'project/.archon/workflows/flow.yaml': 'name: flow\n' };

describe('publishCapture', () => {
  test('ten runs of unchanged source share one entry; a change adds one more', async () => {
    const at = await projectSource();
    for (let i = 0; i < 10; i++) {
      const { runRoot, manifest } = await publish(at, `run-${String(i)}`, PACK);
      expect((await lstat(runRoot)).isSymbolicLink()).toBe(true);
      await loadWorkflowSource(runRoot, manifest.digest, CONFIG);
    }
    expect(await readdir(at.storeDir)).toHaveLength(1);
    expect(await readdir(at.runsDir)).toHaveLength(10);
    expect(await readdir(join(at.root, 'staged-source'))).toHaveLength(0);

    await publish(at, 'run-changed', { 'project/.archon/workflows/flow.yaml': 'name: flow2\n' });
    expect(await readdir(at.storeDir)).toHaveLength(2);
  });

  test('the same bytes under different settings are separate entries', async () => {
    const at = await projectSource();
    const first = await publish(at, 'run-a', PACK);
    const second = await publish(at, 'run-b', PACK, { ...CONFIG, env_var_names: ['TOKEN'] });
    expect(second.manifest.digest).toBe(first.manifest.digest);
    expect(await readdir(at.storeDir)).toHaveLength(2);
    // Each run's settings still match its manifest, which one shared entry could not do.
    await loadWorkflowSource(first.runRoot, first.manifest.digest, first.manifest.source_config);
    await loadWorkflowSource(second.runRoot, second.manifest.digest, second.manifest.source_config);
  });

  test('two publishes of one key at once leave one entry both runs read', async () => {
    const at = await projectSource();
    const a = await stage(at, 'run-a', PACK);
    const b = await stage(at, 'run-b', PACK);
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
    expect(await readdir(at.storeDir)).toHaveLength(1);
    await loadWorkflowSource(join(at.runsDir, 'run-a'), a.manifest.digest, CONFIG);
    await loadWorkflowSource(join(at.runsDir, 'run-b'), b.manifest.digest, CONFIG);
  });

  test('a damaged entry fails its runs, and the next publish of those bytes replaces it', async () => {
    const at = await projectSource();
    const first = await publish(at, 'run-a', PACK);
    const [key] = await readdir(at.storeDir);
    await writeFile(
      join(at.storeDir, key ?? '', 'project/.archon/workflows/flow.yaml'),
      'tampered'
    );
    await expect(loadWorkflowSource(first.runRoot, first.manifest.digest, CONFIG)).rejects.toThrow(
      WorkflowSourceIntegrityError
    );

    const warn = spyOn(log.getLog(), 'warn');
    try {
      await publish(at, 'run-b', PACK);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.any(WorkflowSourceIntegrityError) }),
        'workflow.source_store_entry_replaced'
      );
    } finally {
      warn.mockRestore();
    }
    expect(await readdir(at.storeDir)).toEqual([key]);
    await loadWorkflowSource(first.runRoot, first.manifest.digest, CONFIG);
  });

  test("removing a run's source path removes only its link", async () => {
    const at = await projectSource();
    const { runRoot, manifest } = await publish(at, 'run-a', PACK);
    await publish(at, 'run-b', PACK);
    await rm(runRoot, { recursive: true, force: true });
    expect(await readdir(at.runsDir)).toEqual(['run-b']);
    await loadWorkflowSource(join(at.runsDir, 'run-b'), manifest.digest, CONFIG);
  });
});

describe('entryKey', () => {
  test('ignores when a capture was taken and key order, but not its settings', async () => {
    const at = await projectSource();
    const { manifest } = await stage(at, 'run-a', PACK);
    const reordered = Object.fromEntries(Object.entries(manifest).reverse());
    const later = workflowSourceManifestSchema.parse({
      ...reordered,
      captured_at: '2030-01-01T00:00:00.000Z',
      workflow_name: 'older-build-stamp',
    });
    expect(entryKey(later)).toBe(entryKey(manifest));
    expect(entryKey({ ...manifest, origin: '/elsewhere' })).not.toBe(entryKey(manifest));
  });
});

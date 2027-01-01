// @archon-test-isolated
import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { restoreWrite } from '@archon/paths/writable-tree';
import {
  makeRun,
  makeStore,
  mockEmitter,
  mockExecuteDagWorkflow,
  resetExecutorMocks,
  resumeOf,
  startWorkflow,
} from './executor/test-utils';
import { WORKFLOW_SOURCE_METADATA_KEY } from './schemas';
import type { IWorkflowStore } from './store';
import { TerminalStatusWriteError } from './terminal-status-write';
import { keepAwake } from './utils/keep-awake';
import { DEFAULT_WORKFLOW_SOURCE_CONFIG } from './workflow-source';
import {
  digestEntries,
  foldDigest,
  writeManifest,
  type WorkflowSourceManifest,
} from './workflow-source/manifest';
import { publishCapture } from './workflow-source/store';

const trackTempRoot = trackTempRoots();
beforeEach(resetExecutorMocks);

/**
 * A running run with a recorded capture. `shared` publishes it the way a current build
 * does, as a link into the project's source store; otherwise it is a run's own directory,
 * the shape a build before the store wrote.
 */
async function sourceRun(withFile = false, shared = false) {
  const temp = trackTempRoot(await mkdtemp(join(tmpdir(), 'executor-source-')));
  const staging = shared ? join(temp, 'staged') : temp;
  await mkdir(staging, { recursive: true });
  const content = 'original';
  if (withFile) await writeFile(join(staging, 'source.txt'), content);
  const manifest: WorkflowSourceManifest = {
    version: 1,
    engine_version: 'test',
    origin: temp,
    captured_at: new Date().toISOString(),
    digest: foldDigest(await digestEntries(staging)),
    file_count: withFile ? 1 : 0,
    byte_count: withFile ? Buffer.byteLength(content) : 0,
    scopes: [],
    source_config: DEFAULT_WORKFLOW_SOURCE_CONFIG,
  };
  await writeManifest(staging, manifest);
  const root = shared ? join(temp, 'workflow-source', 'runs', 'run') : temp;
  // The store publication derives from `root`: beside its runs directory.
  const storeDir = join(temp, 'workflow-source', 'store');
  const storeKey = shared ? await publishCapture({ staging, runRoot: root }) : undefined;
  const run = makeRun({
    metadata: {
      [WORKFLOW_SOURCE_METADATA_KEY]: {
        version: 1,
        root,
        origin: temp,
        captured_at: manifest.captured_at,
        digest: manifest.digest,
        ...(storeKey !== undefined ? { store_key: storeKey } : {}),
        file_count: manifest.file_count,
        byte_count: manifest.byte_count,
      },
    },
  });
  const store = makeStore({
    canBeShared: () => false,
    getWorkflowRun: mock(async () => run),
    getWorkflowRunStatus: mock(async () => run.status),
    failWorkflowRun: mock<IWorkflowStore['failWorkflowRun']>(async (_id, error) => {
      run.status = 'failed';
      run.metadata.error = error;
      return { failed: true };
    }),
  });
  return { root, storeDir, storeKey, run, store };
}

type Rejection = 'release' | 'follow-up read' | 'source_config pin';
const rejections: Rejection[] = ['release', 'follow-up read', 'source_config pin'];

async function rejectingSource(operation: Rejection) {
  const fixture = await sourceRun();
  const { root, run, store } = fixture;
  const error = new Error(`${operation} unavailable`);
  const reached = mock(() => {
    expect(run.status).toBe('running');
    throw error;
  });
  if (operation === 'source_config pin') {
    store.updateWorkflowRun = mock(async (id, patch) => {
      if (patch.metadata?.[WORKFLOW_SOURCE_METADATA_KEY]) {
        expect(id).toBe(run.id);
        expect(patch.metadata[WORKFLOW_SOURCE_METADATA_KEY]).toMatchObject({
          source_config: DEFAULT_WORKFLOW_SOURCE_CONFIG,
        });
        reached();
      }
    });
  } else {
    await rm(join(root, 'manifest.json'));
    store.releaseRunForUnreadableSource = mock(async () => {
      if (operation === 'release') reached();
      return { released: false };
    });
    if (operation === 'follow-up read') {
      // Only the follow-up read rejects; the executor's exit read sees the failed run.
      store.getWorkflowRun = mock<IWorkflowStore['getWorkflowRun']>(
        async () => run
      ).mockImplementationOnce(async id => {
        expect(id).toBe(run.id);
        expect(store.releaseRunForUnreadableSource).toHaveBeenCalledTimes(1);
        return reached();
      });
    }
  }
  return { ...fixture, error, reached };
}

async function withKeepAwakeCheck(operation: () => Promise<void>) {
  const acquire = spyOn(keepAwake, 'acquire');
  const release = spyOn(keepAwake, 'release');
  try {
    await operation();
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(keepAwake.activeCount()).toBe(0);
  } finally {
    acquire.mockRestore();
    release.mockRestore();
  }
}

describe('post-admission source store rejections', () => {
  it.each(rejections)('%s fails the owned run with the original diagnostic', async operation => {
    const { run, store, error, reached } = await rejectingSource(operation);
    await withKeepAwakeCheck(async () => {
      const result = await startWorkflow({ store, options: resumeOf(run) }).catch(
        (error: unknown) => error
      );
      expect(reached).toHaveBeenCalledTimes(1);
      expect(run.status).toBe('failed');
      expect(result).toEqual({ success: false, workflowRunId: run.id, error: error.message });
      expect(store.failWorkflowRun).toHaveBeenCalledTimes(1);
      expect(store.failWorkflowRun).toHaveBeenCalledWith(run.id, error.message, {
        exitReason: 'unhandled_error',
      });
      expect(run.metadata.error).toBe(error.message);
      expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
    });
  });

  it.each(rejections)('%s exposes both errors if the failure write rejects', async operation => {
    const { run, store, error, reached } = await rejectingSource(operation);
    const writeError = new Error('terminal write unavailable');
    store.failWorkflowRun = mock(async () => {
      throw writeError;
    });
    await withKeepAwakeCheck(async () => {
      const caught = await startWorkflow({ store, options: resumeOf(run) }).catch(
        (error: unknown) => error
      );
      expect(caught).toBeInstanceOf(TerminalStatusWriteError);
      if (!(caught instanceof TerminalStatusWriteError)) throw new Error('missing typed marker');
      expect(caught.message).toContain(error.message);
      expect(caught.message).toContain(writeError.message);
      expect(caught.cause).toBe(writeError);
      expect(reached).toHaveBeenCalledTimes(1);
      expect(store.failWorkflowRun).toHaveBeenCalledTimes(1);
      expect(store.failWorkflowRun).toHaveBeenCalledWith(run.id, error.message, {
        exitReason: 'unhandled_error',
      });
      expect(run.status).toBe('running');
      expect(store.getWorkflowRunStatus).not.toHaveBeenCalled();
      expect(mockEmitter.emit).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'workflow_failed' })
      );
      expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
    });
  });
});

describe('stopped source establishment', () => {
  it.each([true, false])('preserves a stopped source result when released=%s', async released => {
    const { root, run, store } = await sourceRun();
    await rm(join(root, 'manifest.json'));
    store.releaseRunForUnreadableSource = mock(async () => {
      if (released) run.status = 'paused';
      return { released };
    });
    await withKeepAwakeCheck(async () => {
      expect(await startWorkflow({ store, options: resumeOf(run) })).toEqual(
        released
          ? { success: true, paused: true, workflowRunId: run.id }
          : {
              success: false,
              workflowRunId: run.id,
              error: 'Workflow status changed before source release',
            }
      );
      expect(store.releaseRunForUnreadableSource).toHaveBeenCalledTimes(1);
      expect(run.status).toBe(released ? 'paused' : 'running');
      expect(store.failWorkflowRun).not.toHaveBeenCalled();
      expect(store.getWorkflowRunStatus).not.toHaveBeenCalled();
      expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
    });
  });

  it.each([false, true])(
    'fails closed on source drift, failure write rejects=%s',
    async rejects => {
      const { root, run, store } = await sourceRun(true);
      await writeFile(join(root, 'source.txt'), 'altered');
      const writeError = new Error('integrity failure write unavailable');
      if (rejects) {
        store.failWorkflowRun = mock(async () => {
          throw writeError;
        });
      }
      await withKeepAwakeCheck(async () => {
        const result = startWorkflow({ store, options: resumeOf(run) });
        if (rejects) {
          await expect(result).rejects.toMatchObject({
            name: 'TerminalStatusWriteError',
            cause: writeError,
          });
        } else {
          expect(await result).toMatchObject({
            success: false,
            workflowRunId: run.id,
            error: expect.stringContaining('missing or altered'),
          });
          expect(run.status).toBe('failed');
          expect(run.metadata.error).toContain('missing or altered');
        }
        expect(store.failWorkflowRun).toHaveBeenCalledTimes(1);
        expect(store.failWorkflowRun).toHaveBeenCalledWith(
          run.id,
          expect.stringContaining('missing or altered'),
          { exitReason: 'source_unavailable' }
        );
        expect(store.releaseRunForUnreadableSource).not.toHaveBeenCalled();
        expect(store.getWorkflowRunStatus).not.toHaveBeenCalled();
        expect(mockEmitter.emit).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: 'workflow_failed' })
        );
        expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
      });
    }
  );
});

describe('a resumed run reads the capture it recorded', () => {
  it.each([true, false])('resumes from its capture, shared=%s', async shared => {
    const { run, store } = await sourceRun(true, shared);
    await startWorkflow({ store, options: resumeOf(run) });
    // The mocked DAG returns without finalizing, which the executor records as its own
    // failure; what matters here is that the source was established and the DAG ran.
    expect(store.failWorkflowRun).not.toHaveBeenCalledWith(run.id, expect.anything(), {
      exitReason: 'source_unavailable',
    });
    expect(mockExecuteDagWorkflow).toHaveBeenCalledTimes(1);
  });

  // Windows has no POSIX permission bits to change; the case runs on POSIX hosts only.
  it.skipIf(process.platform === 'win32')(
    'fails closed when only the permissions in its stored capture changed',
    async () => {
      const { run, store, storeDir, storeKey } = await sourceRun(true, true);
      await chmod(join(storeDir, storeKey ?? '', 'source.txt'), 0o755);
      expect(await startWorkflow({ store, options: resumeOf(run) })).toMatchObject({
        success: false,
      });
      expect(store.failWorkflowRun).toHaveBeenCalledWith(run.id, expect.any(String), {
        exitReason: 'source_unavailable',
      });
      expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
    }
  );

  // A keyed run's link is its one reference to its entry: a missing entry or link fails the
  // run, the link is never recreated, and no copy outside the store stands in.
  it.each([
    'a lost link',
    'a same-named copy outside the store',
    'a link at the store key to a copy outside the store',
    'a wrong recorded key',
  ])('fails closed when its stored entry is reached only through %s', async variant => {
    const { root, run, store, storeDir, storeKey } = await sourceRun(true, true);
    const entry = join(storeDir, storeKey ?? '');
    const backup = join(storeDir, '..', 'backup', storeKey ?? '');
    const link = process.platform === 'win32' ? 'junction' : 'dir';
    if (variant === 'a wrong recorded key') {
      const record = run.metadata[WORKFLOW_SOURCE_METADATA_KEY] as Record<string, unknown>;
      run.metadata[WORKFLOW_SOURCE_METADATA_KEY] = { ...record, store_key: 'f'.repeat(64) };
    } else if (variant === 'a lost link') {
      await rm(root, { recursive: true, force: true });
    } else {
      await mkdir(join(backup, '..'), { recursive: true });
      // A sealed directory cannot move to another parent; lift the seal to stage the copy.
      await restoreWrite(entry);
      await rename(entry, backup);
      if (variant === 'a same-named copy outside the store') {
        await rm(root, { recursive: true, force: true });
        await symlink(backup, root, link);
      } else {
        // The run's link is untouched; the key slot itself redirects outside the store.
        await symlink(backup, entry, link);
      }
    }
    expect(await startWorkflow({ store, options: resumeOf(run) })).toMatchObject({
      success: false,
    });
    expect(store.failWorkflowRun).toHaveBeenCalledWith(run.id, expect.any(String), {
      exitReason: 'source_unavailable',
    });
    expect(store.releaseRunForUnreadableSource).not.toHaveBeenCalled();
    expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
  });

  // A sub-run its parent resumed: no resume of its own asked whose the files are.
  it('pauses instead when another home may hold the missing files', async () => {
    const { root, run, store } = await sourceRun(true, true);
    store.canBeShared = () => true;
    store.releaseRunForUnreadableSource = mock(async () => ({ released: true }));
    await rm(root, { recursive: true, force: true });
    expect(await startWorkflow({ store, options: resumeOf(run) })).toMatchObject({ paused: true });
    expect(store.releaseRunForUnreadableSource).toHaveBeenCalledTimes(1);
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
  });

  it('fails closed when the shared store entry it links to was altered', async () => {
    const { run, store, storeDir, storeKey } = await sourceRun(true, true);
    // Entries are sealed read-only; the alteration is deliberate, so lift the seal first.
    await restoreWrite(join(storeDir, storeKey ?? ''));
    await writeFile(join(storeDir, storeKey ?? '', 'source.txt'), 'altered');
    expect(await startWorkflow({ store, options: resumeOf(run) })).toMatchObject({
      success: false,
    });
    expect(store.failWorkflowRun).toHaveBeenCalledWith(run.id, expect.any(String), {
      exitReason: 'source_unavailable',
    });
    expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
  });
});

// @archon-test-isolated
import { beforeEach, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { IWorkflowEngine, WorkflowResumeInput } from '@archon/workflows/engine-port';
import type { WorkflowDeps } from '@archon/workflows/deps';
import { ResumeCheckoutReleasedError, WorkflowNotResumableError } from '@archon/workflows/store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { HeadlessPlatform } from './headless-platform';

const pausedRun: WorkflowRun = {
  origin: { conversationId: 'sdk-run' },
  id: 'run',
  workflow_name: 'deliver',
  conversation_id: 'sdk-run',
  parent_conversation_id: null,
  codebase_id: null,
  status: 'paused',
  outcome: null,
  completed_outcome: null,
  user_message: 'deliver',
  metadata: {},
  active_phase_started_at: null,
  started_at: new Date(),
  completed_at: null,
  last_activity_at: null,
  working_path: import.meta.dir,
  user_id: null,
  parent_run_id: null,
  adopted_from_run_id: null,
  output_root: null,
  checkout_baseline: null,
  files_retired_at: null,
  item_id: null,
};
const close = mock(async () => {});
const realRunLiveOwner = { ...(await import('../services/run-live-owner')) };
mock.module('../services/run-live-owner', () => ({
  ...realRunLiveOwner,
  startRunLiveOwner: async () => ({ close }),
  RunLiveOwnerAlreadyOwnedError: class extends Error {},
}));
const resolveRunWorkflow = mock(async () => ({
  ok: true,
  workflow: { name: 'deliver', nodes: [] },
}));
mock.module('./resolve-run-workflow', () => ({ resolveRunWorkflow }));
const realResumeAi = { ...(await import('./resume-ai')) };
mock.module('./resume-ai', () => ({ ...realResumeAi, assertResumeAiReady: async () => {} }));
const { resumeRunContinuation } = await import('./continuation-resume');
beforeEach(() => {
  close.mockClear();
  resolveRunWorkflow.mockClear();
});

function headlessHost(run: WorkflowRun, released?: ResumeCheckoutReleasedError) {
  const failWorkflowRun = mock(async () => ({ failed: true }));
  const resume = mock<IWorkflowEngine['resume']>(async () => ({
    runId: run.id,
    settled: Promise.resolve({ success: true, workflowRunId: run.id }),
  }));
  const engine = { resume } as unknown as IWorkflowEngine;
  const store = {
    canBeShared: () => false,
    getWorkflowRun: async () => run,
    readCheckoutRefusal: async () => released,
    failWorkflowRun,
  };
  const deps = { store } as unknown as WorkflowDeps;
  return { host: { deps, engine }, resume, failWorkflowRun };
}
const headlessContext = async () =>
  ({ kind: 'ready', platform: new HeadlessPlatform(), conversationId: 'sdk-run' }) as const;

test('a codebase run without a project resolver stays unresolved and is never resumed', async () => {
  const { host, resume } = headlessHost({ ...pausedRun, codebase_id: 'cb' });
  const admission = await resumeRunContinuation(host, pausedRun.id, headlessContext);
  expect(admission).toEqual({
    kind: 'unavailable',
    reason: expect.stringContaining('only the Archon host that registered it'),
  });
  expect(resume).not.toHaveBeenCalled();
});

test('a run whose files retention removed is refused, naming retention, before its source is read', async () => {
  const retired = { ...pausedRun, status: 'failed' as const, files_retired_at: new Date(0) };
  const { host, resume } = headlessHost(retired);
  const admission = await resumeRunContinuation(host, retired.id, headlessContext);
  expect(admission).toMatchObject({
    kind: 'refused',
    refusal: { kind: 'run_files_retired', message: expect.stringMatching(/run-file retention/i) },
  });
  expect(resolveRunWorkflow).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
});

test('a gone checkout is refused as gone even when this host cannot read the run source', async () => {
  const unreadable = { ...pausedRun, files_retired_at: new Date(0) };
  const gone = new ResumeCheckoutReleasedError(pausedRun, undefined, true);
  const { host } = headlessHost(unreadable, gone);
  expect(await resumeRunContinuation(host, pausedRun.id, headlessContext)).toMatchObject({
    kind: 'refused',
    refusal: { kind: 'checkout_released', gone: true },
  });
});

test('a codebase-less paused run resumes from its own working path without host records', async () => {
  const { host, resume } = headlessHost(pausedRun);
  const admission = await resumeRunContinuation(host, pausedRun.id, headlessContext);
  expect(admission.kind).toBe('accepted');
  expect(resolveRunWorkflow).toHaveBeenCalledWith(
    host.deps,
    pausedRun,
    import.meta.dir,
    expect.any(HeadlessPlatform)
  );
  const input = resume.mock.calls[0]?.[0] as WorkflowResumeInput;
  expect(input.cwd).toBe(import.meta.dir);
  if (admission.kind === 'accepted') await admission.settled;
  expect(close).toHaveBeenCalledTimes(1);
});

test('a lost claim closes its live owner before returning the refusal', async () => {
  const { host, resume } = headlessHost(pausedRun);
  resume.mockRejectedValueOnce(new WorkflowNotResumableError(pausedRun.id, 'running'));
  let closed = false;
  close.mockImplementationOnce(async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    closed = true;
  });

  const admission = await resumeRunContinuation(host, pausedRun.id, headlessContext);

  expect(resume).toHaveBeenCalledTimes(1);
  expect(admission).toEqual({
    kind: 'refused',
    refusal: {
      kind: 'already_continuing',
      message: `Run ${pausedRun.id} is already continuing in another process.`,
    },
    error: expect.any(WorkflowNotResumableError),
  });
  expect(close).toHaveBeenCalledTimes(1);
  expect(closed).toBe(true);
});

const trackTempRoot = trackTempRoots();

test('a run whose stored source entry is gone is failed and refused, never resumed', async () => {
  const home = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-continuation-source-')));
  const link = join(home, 'workflow-source', 'runs', pausedRun.id);
  const entry = join(home, 'workflow-source', 'store', 'a'.repeat(64));
  // The run's link is in place, but the entry it points at is gone.
  await mkdir(join(link, '..'), { recursive: true });
  await symlink(entry, link, process.platform === 'win32' ? 'junction' : 'dir');
  const keyed: WorkflowRun = {
    ...pausedRun,
    metadata: {
      execution_claim: 'claim-1',
      workflow_source: {
        version: 1,
        root: link,
        origin: '/authoring',
        captured_at: '2026-01-01T00:00:00.000Z',
        digest: 'digest',
        store_key: 'a'.repeat(64),
        file_count: 0,
        byte_count: 0,
      },
    },
  };
  const { host, resume, failWorkflowRun } = headlessHost(keyed);

  const admission = await resumeRunContinuation(host, keyed.id, headlessContext);

  expect(admission).toMatchObject({
    kind: 'refused',
    refusal: { kind: 'source_unavailable', message: expect.stringContaining(entry) },
  });
  expect(failWorkflowRun).toHaveBeenCalledWith(keyed.id, expect.stringContaining(link), {
    exitReason: 'source_unavailable',
    expectedExecutionClaim: 'claim-1',
    pausedUnderClaim: true,
  });
  expect(resolveRunWorkflow).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
});

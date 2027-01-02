// @archon-test-isolated
import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getArchonConfigPath } from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { createFileWorkflowHost } from '@archon/core/workflows/file-host';
import { VERIFICATION_IMAGE_RECORD_DIR } from '@archon/core/services/cleanup/run-verification-images';
import { isRunOwnedByThisProcess, startRunLiveOwner } from '@archon/core/services/run-live-owner';
import { registerHostProviders } from '@archon/core/providers/register-host-providers';
import { clearRegistry } from '@archon/providers';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { defaultPlatformPolicies } from '@archon/adapters/platform-policies';
import { ContainerBackend } from '@archon/isolation';
import * as isolation from '@archon/isolation';
import * as git from '@archon/git';
import * as credentials from '@archon/workflows/run-preflight';
import type { RunPreflightNotes } from '@archon/workflows/run-preflight';
import * as subprocess from '@archon/workflows/subprocess';
import { isWorkflowWaitContext, type WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowResumeOptions } from '@archon/workflows/engine-port';
import { makeTestResolvedWorkflow } from '@archon/workflows/test-utils';
import { executionClaim } from '@archon/workflows/store';
import { captureCommand } from '../test-support/command';
import { route, runRoute } from '../test-support/cli-route';
import { settle } from '../test-support/in-process-executor';
import * as routeLoader from '../routes/route-loader';
import { CLIAdapter } from '../adapters/cli-adapter';
import { ownResumedRun } from './workflow-resume-owner';
import { operatorOperationCommand } from './operator-operations';
import { continueResumedRun } from './workflow-control';

const NO_NOTES: RunPreflightNotes = { credentials: [], modelListings: [] };

const roots = trackTempRoots();
const restores: (() => void)[] = [];
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  clearRegistry();
});
function watch<T extends { mockRestore(): void }>(spy: T): T {
  restores.push(() => spy.mockRestore());
  return spy;
}

/**
 * A scratch home on the file store, holding a folder project whose `resume` workflow runs
 * `first` then `second`. Every container backend call is stubbed, so no Docker is needed.
 */
async function fixture(body: (f: Awaited<ReturnType<typeof prepare>>) => Promise<void>) {
  const root = roots(await realpath(await mkdtemp(join(tmpdir(), 'container-resume-'))));
  const home = join(root, 'home');
  await mkdir(home, { recursive: true });
  // The CLI's own hosts (a start, its executor) open the store this test's host does.
  await writeFile(getArchonConfigPath(home), 'store: files\n');
  const result = await captureCommand({ ARCHON_HOME: home }, async () => {
    setPlatformPolicies(defaultPlatformPolicies);
    await registerHostProviders();
    // The CLI registers providers before a route; here they are already registered.
    watch(spyOn(routeLoader, 'registerProviders')).mockResolvedValue();
    await body(await prepare(root, home));
  });
  expect(result.status, result.output).toBe(0);
}

async function prepare(root: string, home: string) {
  const cwd = join(root, 'folder');
  await mkdir(join(cwd, '.archon/workflows'), { recursive: true });
  // Without the bundled workflows, each command's discovery reads only resume.yaml;
  // container resume does not depend on them, and expanding them cost ~300 ms per call.
  await writeFile(join(cwd, '.archon/config.yaml'), 'defaults:\n  loadDefaultWorkflows: false\n');
  await writeFile(
    join(cwd, '.archon/workflows/resume.yaml'),
    'name: resume\ndescription: resume proof\nnodes:\n  - id: first\n    bash: echo first\n  - id: second\n    depends_on: [first]\n    bash: echo second\n'
  );
  const storeRoot = join(home, 'store');
  const host = await createFileWorkflowHost(storeRoot);
  const codebase = await host.records.codebases.createCodebase({
    name: 'folder',
    default_cwd: cwd,
    kind: 'folder',
  });
  const store = host.deps.store;
  const envId = 'retained-overlay';
  const overlay = { contents: 'unapplied edits' };
  const resume = watch(spyOn(ContainerBackend.prototype, 'resumeEnv')).mockImplementation(
    async id => {
      expect(id).toBe(envId);
      return {
        cwd,
        execContext: { kind: 'container', containerId: 'restarted' },
        envId,
        overlayMode: 'native',
      };
    }
  );
  const releaseImages = watch(
    spyOn(ContainerBackend.prototype, 'releaseVerificationImages')
  ).mockResolvedValue();
  const defaultRelease = watch(spyOn(isolation, 'releaseRunVerificationImages')).mockRejectedValue(
    new Error('wrong daemon')
  );
  const destroy = watch(spyOn(ContainerBackend.prototype, 'destroy')).mockResolvedValue();
  const suspend = watch(spyOn(ContainerBackend.prototype, 'suspend')).mockResolvedValue();
  const finalize = watch(spyOn(ContainerBackend.prototype, 'finalize')).mockResolvedValue({
    requiresApproval: false,
    reviewDigest: 'reviewed-digest',
  });
  // The gate's approval path asks for the digest; answer with what `finalize` says.
  watch(spyOn(ContainerBackend.prototype, 'finalizeForApproval')).mockImplementation(
    async (id: string) => ({ ...(await finalize(id)), reviewDigest: 'reviewed-digest' })
  );
  const apply = watch(spyOn(ContainerBackend.prototype, 'applyChanges')).mockImplementation(
    async (id, reviewDigest) => {
      expect(id).toBe(envId);
      expect(reviewDigest).toBe('reviewed-digest');
      expect(overlay.contents).toBe('unapplied edits');
      return { filesApplied: 1, filesDeleted: 0, warnings: [] };
    }
  );
  const discard = watch(spyOn(ContainerBackend.prototype, 'discardChanges')).mockResolvedValue();
  // The node-start checkout probe runs `docker exec` through execFileAsync; answer it as a
  // missing container would instead of spawning a real docker for the made-up container id.
  watch(spyOn(git, 'execFileAsync')).mockRejectedValue(new Error('No such container'));
  const auth = watch(spyOn(credentials, 'assertRunCredentials')).mockResolvedValue(NO_NOTES);
  // Set by a test whose resumed node builds a verification image. The container mounts
  // `$ARTIFACTS_DIR` at the same host path, so the node's `docker build --iidfile` record
  // lands where cleanup looks for it.
  const node = { buildsImage: false };
  const execute = watch(spyOn(subprocess, 'runSubprocess')).mockImplementation(
    async (context, _cmd, _args, options) => {
      expect(context).toEqual({ kind: 'container', containerId: 'restarted' });
      if (node.buildsImage) {
        const artifacts = options.env.ARTIFACTS_DIR;
        if (!artifacts) throw new Error('Missing $ARTIFACTS_DIR');
        await mkdir(join(artifacts, VERIFICATION_IMAGE_RECORD_DIR), { recursive: true });
        await writeFile(join(artifacts, VERIFICATION_IMAGE_RECORD_DIR, 'check'), 'sha256:built');
      }
      return { stdout: 'second', stderr: '', credentialValues: [] };
    }
  );
  async function paused(decision?: 'approved' | 'rejected') {
    const run = await store.createWorkflowRun({
      workflow_name: 'resume',
      user_message: '',
      codebase_id: codebase.id,
      metadata: { isolation: 'container', isolation_env_id: envId },
    });
    await store.claimPendingWorkflowRun(run.id, cwd);
    await store.persistWorkflowEvent({
      workflow_run_id: run.id,
      event_type: 'node_completed',
      step_name: 'first',
      data: { node_output: 'first' },
    });
    if (decision)
      await store.persistWorkflowEvent({
        workflow_run_id: run.id,
        event_type: 'node_completed',
        step_name: 'second',
        data: { node_output: 'second' },
      });
    // An answered pause: the write-back wait with its decision, or a plain question.
    if (decision)
      await store.updateWorkflowRun(run.id, {
        metadata: {
          pending_writeback: { envId, reviewDigest: 'reviewed-digest', pauseId: 'original-pause' },
        },
      });
    const nodeId = decision ? '__writeback__' : 'review';
    await store.pauseWorkflowRunForWait(
      run.id,
      {
        owner: 'node',
        nodeId,
        kind: 'attention',
        waitingSince: new Date().toISOString(),
        message: 'Review',
        pauseId: 'original-pause',
        ...(decision
          ? {
              form: 'select' as const,
              options: [{ id: 'apply' }, { id: 'discard' }],
              answer: { decision: decision === 'approved' ? 'apply' : 'discard', text: '' },
            }
          : { answer: { text: 'ok' } }),
        answeredVia: 'cli',
        answeredAt: new Date().toISOString(),
      },
      { kind: 'started', stepName: nodeId }
    );
    const candidate = await store.getWorkflowRun(run.id);
    if (!candidate) throw new Error('Missing paused run');
    return candidate;
  }
  /**
   * Start a container run of the folder project (`workflow run --container --no-follow`,
   * executed by the in-process executor) whose overlay holds a change, so it runs both nodes
   * and stops at the engine-raised write-back wait. Returns the run and the wait's occurrence.
   */
  async function launchToWriteBack() {
    // The start refuses a container lane this host cannot run; the backend is stubbed, so
    // the daemon probe answers as a reachable Docker with the runner image would.
    watch(spyOn(isolation, 'dockerPreflight')).mockResolvedValue();
    watch(spyOn(ContainerBackend.prototype, 'prepare')).mockResolvedValue({
      cwd,
      execContext: { kind: 'container', containerId: 'restarted' },
      envId,
      overlayMode: 'native',
    });
    finalize.mockResolvedValue({
      requiresApproval: true,
      reviewDigest: 'reviewed-digest',
      changeSummary: {
        added: ['notes.md'],
        modified: [],
        deleted: [],
        symlinks: [],
        skipped: [],
        totalCount: 1,
        truncated: false,
      },
    });
    // A suite run inside a workflow node inherits its run identity; no command here may act
    // as that node. A runner may have no USER to name the operator by.
    const env = {
      WORKFLOW_ID: '',
      ARCHON_NODE_EXECUTION: '',
      ARCHON_TRIGGER_HOST: '',
      ARCHON_HOME: home,
      ARCHON_USER_ID: 'container-resume',
    };
    const started = await runRoute(env, cwd, route.run, [
      ...['workflow', 'run', '--workflow', 'resume', '--project', 'folder'],
      ...['--container', '--no-follow'],
    ]);
    if (started.exitCode !== 0) throw new Error(started.stderr);
    for (const ran of await settle(env, cwd))
      if (ran.exitCode !== 0) throw new Error(ran.stdout + ran.stderr);
    const [listed] = (await store.listWorkflowRuns()).runs;
    const run = listed && (await store.getWorkflowRun(listed.id));
    if (!run) throw new Error('The launch recorded no run');
    const wait = run.metadata.wait;
    if (!isWorkflowWaitContext(wait) || wait.kind !== 'attention' || !wait.pauseId)
      throw new Error(`The launch did not stop at the write-back wait: ${run.status}`);
    return { run, wait: { ...wait, pauseId: wait.pauseId } };
  }
  /** A second host on the same store: what a restarted server or CLI process opens. */
  const restarted = () => createFileWorkflowHost(storeRoot);
  const accepted = mock((_runId: string) => {});
  /** The resume executor, as `continueResumedRun` calls it, on a paused candidate. */
  const command = (run: WorkflowRun) =>
    ownResumedRun(host, run, outcome => {
      if (outcome.ok) accepted(run.id);
    });
  return {
    accepted,
    releaseImages,
    defaultRelease,
    host,
    store,
    cwd,
    envId,
    overlay,
    resume,
    destroy,
    suspend,
    apply,
    discard,
    auth,
    execute,
    node,
    paused,
    launchToWriteBack,
    restarted,
    command,
  };
}

test('two commands with the same candidate restart only the admitted container', async () => {
  await fixture(async f => {
    const candidate = await f.paused();
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const restart = f.resume.getMockImplementation()!;
    let restarts = 0;
    f.resume.mockImplementation(async id => {
      if (++restarts === 1) {
        entered.resolve();
        await finish.promise;
      }
      return restart(id);
    });
    const listeners = process.listenerCount('SIGTERM');
    const winner = f.command(candidate).then(
      () => undefined,
      error => error
    );
    try {
      await entered.promise;
      expect(process.listenerCount('SIGTERM')).toBe(listeners + 1);
      expect(isRunOwnedByThisProcess(candidate.id)).toBe(true);
      const loser = f.command(candidate);
      // A second restart is allowed through to expose any restart before admission.
      await loser.catch(() => {});
      expect(f.resume).toHaveBeenCalledTimes(1);
      expect(f.destroy).not.toHaveBeenCalled();
      expect(f.suspend).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.accepted).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
      const error = await winner;
      if (f.resume.mock.calls.length === 1) expect(error).toBeUndefined();
    }
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(f.accepted).toHaveBeenCalledTimes(1);
    expect(f.accepted).toHaveBeenCalledWith(candidate.id);
    expect(f.destroy).toHaveBeenCalledTimes(1);
  });
});

test('a stale candidate never restarts or tears down another execution', async () => {
  await fixture(async f => {
    const candidate = await f.paused();
    const admitted = await f.store.resumeWorkflowRun(candidate.id);
    // A first attempt reports the lost claim, so the resume's launcher hears it.
    await expect(f.command(candidate)).rejects.toThrow('already continuing in another process');
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.destroy).not.toHaveBeenCalled();
    expect(f.suspend).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
    expect(executionClaim((await f.store.getWorkflowRun(candidate.id))?.metadata ?? {})).toBe(
      executionClaim(admitted.metadata)
    );
  });
});

test('a live-owner collision fails untouched and permits ordinary retry', async () => {
  await fixture(async f => {
    const candidate = await f.paused();
    const owner = await startRunLiveOwner(candidate.id);
    try {
      const result = await captureCommand({}, () => f.command(candidate));
      expect(result.status).not.toBe(0);
      expect(result.output).toContain(`Run ${candidate.id} was not continued`);
      const untouched = await f.store.getWorkflowRun(candidate.id);
      expect(untouched?.status).toBe('paused');
      expect(untouched?.metadata).toEqual(candidate.metadata);
      expect(f.resume).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.accepted).not.toHaveBeenCalled();
      expect(f.destroy).not.toHaveBeenCalled();
      expect(f.suspend).not.toHaveBeenCalled();
      expect(isRunOwnedByThisProcess(candidate.id)).toBe(true);
    } finally {
      await owner.close();
    }
    await f.command(candidate);
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect((await f.store.getWorkflowRun(candidate.id))?.status).toBe('completed');
  });
});

test.each([undefined, 'approved', 'rejected'] as const)(
  'successful continuation with decision %s retains prepared context',
  async decision => {
    await fixture(async f => {
      const candidate = await f.paused(decision);
      await f.command(
        decision
          ? candidate
          : {
              ...candidate,
              metadata: { ...candidate.metadata, isolation_env_id: 'stale-candidate-env' },
            }
      );
      expect(f.resume).toHaveBeenCalledTimes(1);
      // The engine passes its own run-scoped deps (`withContainerRelease`), not the host's.
      expect(f.auth).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), {
        cwd: f.cwd,
        execContext: { kind: 'container', containerId: 'restarted' },
      });
      expect(f.execute).toHaveBeenCalledTimes(decision ? 0 : 1);
      expect(f.apply).toHaveBeenCalledTimes(decision === 'approved' ? 1 : 0);
      expect(f.discard).toHaveBeenCalledTimes(decision === 'rejected' ? 1 : 0);
      expect((await f.store.getWorkflowRun(candidate.id))?.status).toBe('completed');
      expect(
        (await f.store.listWorkflowEvents(candidate.id)).find(
          event => event.event_type === 'container_resumed'
        )?.data
      ).toMatchObject({ overlayMode: 'native', containerId: 'restarted' });
      expect(f.destroy).toHaveBeenCalledTimes(1);
    });
  }
);

test.each(['apply', 'discard'] as const)(
  'a remote %s answer is recorded with the volume kept, and a CLI resume settles it once',
  async decision => {
    await fixture(async f => {
      const { run, wait } = await f.launchToWriteBack();
      const host = await f.restarted();
      // What the HTTP, Web and chat routes call: the shared answer operation, API origin.
      await host.operations.answerWorkflow(
        run.id,
        { choose: [decision] },
        { kind: 'operator' },
        { via: 'api' }
      );
      const answered = await host.deps.store.getWorkflowRun(run.id);
      expect(answered?.status).toBe('paused');
      expect(answered?.metadata.pending_writeback).toEqual({
        envId: f.envId,
        reviewDigest: 'reviewed-digest',
        pauseId: wait.pauseId,
      });
      expect(answered?.metadata.wait).toMatchObject({
        pauseId: wait.pauseId,
        answer: { decision },
        answeredVia: 'api',
      });
      expect(f.apply).not.toHaveBeenCalled();
      expect(f.discard).not.toHaveBeenCalled();
      expect(f.destroy).not.toHaveBeenCalled();

      // The e2e smoke's leak check reads Docker as soon as `workflow wait` sees the run
      // ended, so the container must go before the completed status is written.
      const statusAtDestroy: (string | undefined)[] = [];
      f.destroy.mockImplementation(async () => {
        statusAtDestroy.push((await host.deps.store.getWorkflowRun(run.id))?.status);
      });
      await continueResumedRun(host, run.id);
      const done = await host.deps.store.getWorkflowRun(run.id);
      expect(done?.status).toBe('completed');
      expect(done?.metadata.writeback_outcome).toBe(decision === 'apply' ? 'applied' : 'discarded');
      expect(f.apply).toHaveBeenCalledTimes(decision === 'apply' ? 1 : 0);
      expect(f.discard).toHaveBeenCalledTimes(decision === 'discard' ? 1 : 0);
      expect(statusAtDestroy).toEqual(['running']);
    });
  }
);

test.each(['apply', 'discard'] as const)(
  'answer --ref records %s and names the resume, and that resume settles it once',
  async decision => {
    await fixture(async f => {
      const { run, wait } = await f.launchToWriteBack();
      const host = await f.restarted();
      const ref = `${run.id}:${wait.pauseId}`;
      const answered = await captureCommand(process.env, () =>
        operatorOperationCommand(
          host,
          'attentionAnswer',
          { ref, choose: [decision] },
          false,
          process.env
        )
      );
      expect(answered.status).toBe(0);
      expect(answered.stdout).toContain(`Continue it with archon workflow resume --run ${run.id}.`);
      expect((await host.deps.store.getWorkflowRun(run.id))?.status).toBe('paused');
      expect(f.apply).not.toHaveBeenCalled();
      expect(f.discard).not.toHaveBeenCalled();
      expect(f.destroy).not.toHaveBeenCalled();

      await continueResumedRun(host, run.id);
      const done = await host.deps.store.getWorkflowRun(run.id);
      expect(done?.status).toBe('completed');
      expect(done?.metadata.writeback_outcome).toBe(decision === 'apply' ? 'applied' : 'discarded');
      expect(f.apply).toHaveBeenCalledTimes(decision === 'apply' ? 1 : 0);
      expect(f.discard).toHaveBeenCalledTimes(decision === 'discard' ? 1 : 0);
      expect(f.destroy).toHaveBeenCalledTimes(1);
      // The answer is spent: answering again is refused and settles nothing twice.
      expect(
        await operatorOperationCommand(
          host,
          'attentionAnswer',
          { ref, choose: ['apply'] },
          true,
          process.env
        )
      ).not.toBe(0);
      expect(f.apply).toHaveBeenCalledTimes(decision === 'apply' ? 1 : 0);
    });
  }
);

test('a failed apply after an answered write-back wait fails the run and keeps the overlay', async () => {
  await fixture(async f => {
    const { run, wait } = await f.launchToWriteBack();
    f.apply.mockRejectedValueOnce(new Error('cp: No space left on device'));
    const host = await f.restarted();
    const ref = `${run.id}:${wait.pauseId}`;
    expect(
      await operatorOperationCommand(
        host,
        'attentionAnswer',
        { ref, choose: ['apply'] },
        true,
        process.env
      )
    ).toBe(0);
    await expect(continueResumedRun(host, run.id)).rejects.toThrow();
    const failed = await host.deps.store.getWorkflowRun(run.id);
    expect(failed?.status).toBe('failed');
    expect(failed?.metadata.pending_writeback).toEqual({
      envId: f.envId,
      reviewDigest: 'reviewed-digest',
      pauseId: wait.pauseId,
    });
    expect(failed?.metadata.writeback_resolved).toBeUndefined();
    expect(f.apply).toHaveBeenCalledTimes(1);
    // The overlay volume is the only copy of the unapplied changes.
    expect(f.destroy).not.toHaveBeenCalled();
  });
});

test.each(['restart', 'credentials'] as const)(
  '%s rejection fails the run, preserves decisions and overlay and permits retry',
  async failure => {
    await fixture(async f => {
      const candidate = await f.paused('approved');
      const beforeEvents = await f.store.listWorkflowEvents(candidate.id);
      if (failure === 'restart') f.resume.mockRejectedValueOnce(new Error('restart refused'));
      else {
        f.auth.mockImplementation(async (...args) => {
          if (typeof args[2] === 'object' && args[2]?.execContext?.kind === 'container')
            throw new Error('credentials refused');
          return NO_NOTES;
        });
      }
      const error = await f.command(candidate).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(`${failure} refused`);
      expect((error as Error).message).toContain('The run is marked failed');
      expect((error as Error).message).not.toContain('failed to load prior run state');
      const failed = await f.store.getWorkflowRun(candidate.id);
      expect(failed?.status).toBe('failed');
      expect(failed?.metadata).not.toHaveProperty('pause_cause');
      expect(failed?.metadata.pending_writeback).toEqual(candidate.metadata.pending_writeback);
      expect(failed?.metadata.wait).toEqual(candidate.metadata.wait);
      const events = await f.store.listWorkflowEvents(candidate.id);
      expect(events.filter(event => event.event_type !== 'container_stopped')).toEqual([
        ...beforeEvents,
        expect.objectContaining({ event_type: 'workflow_unpaused' }),
        expect.objectContaining({ event_type: 'workflow_failed' }),
      ]);
      expect(f.overlay.contents).toBe('unapplied edits');
      expect(f.destroy).not.toHaveBeenCalled();
      // Only a container this resume restarted has to be stopped again.
      expect(f.suspend).toHaveBeenCalledTimes(failure === 'restart' ? 0 : 1);
      expect(f.apply).not.toHaveBeenCalled();
      expect(f.accepted).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
      f.auth.mockResolvedValue(NO_NOTES);
      if (!failed) throw new Error('Missing failed run');
      await f.command(failed);
      expect(f.apply).toHaveBeenCalledTimes(1);
      expect((await f.store.getWorkflowRun(candidate.id))?.metadata.writeback_outcome).toBe(
        'applied'
      );
    });
  }
);

test('a resume that finds the container and its changes gone names the restart, not a resume', async () => {
  await fixture(async f => {
    const { id, codebase_id } = await f.paused();
    if (!codebase_id) throw new Error('Missing project');
    const env = await f.host.records.isolation.create({
      codebase_id,
      workflow_type: 'task',
      workflow_id: id,
      provider: 'container',
      working_path: f.cwd,
      branch_name: git.toBranchName('container'),
    });
    await f.store.updateWorkflowRun(id, { metadata: { isolation_env_id: env.id } });
    const candidate = await f.store.getWorkflowRun(id);
    if (!candidate) throw new Error('Missing paused run');
    f.resume.mockImplementationOnce(async envId => {
      await f.host.records.isolation.updateStatus(envId, 'destroyed');
      throw new Error('both the container and its overlay volume are gone');
    });
    const error = await f.command(candidate).catch((e: unknown) => e);
    expect((error as Error).message).toContain(`archon workflow restart --run ${id}`);
    expect((error as Error).message).not.toContain('archon workflow resume');
  });
});

test('a preparation failure whose failed-status write is refused does not claim the run failed', async () => {
  await fixture(async f => {
    const candidate = await f.paused('approved');
    f.resume.mockRejectedValueOnce(new Error('restart refused'));
    watch(spyOn(f.store, 'failWorkflowRun')).mockRejectedValueOnce(
      new Error('SQLITE_BUSY: database is locked')
    );
    const error = await f.command(candidate).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('restart refused');
    expect(message).toContain('could not be marked failed');
    expect(message).toContain('SQLITE_BUSY: database is locked');
    expect(message).not.toContain('The run is marked failed');
    expect((await f.store.getWorkflowRun(candidate.id))?.status).toBe('running');
    expect(f.execute).not.toHaveBeenCalled();
  });
});

// The rejection table above covers both setup failures; one shows each retry path below.
test('a restart failure before the first node permits source-release retry', async () => {
  await fixture(async f => {
    const run = await f.store.createWorkflowRun({
      workflow_name: 'resume',
      user_message: '',
      metadata: { isolation: 'container', isolation_env_id: f.envId },
    });
    const claimed = await f.store.claimPendingWorkflowRun(run.id, f.cwd);
    if (!claimed) throw new Error('Failed to claim source-release fixture');
    await f.store.releaseRunForUnreadableSource(run.id, {
      claimId: executionClaim(claimed.metadata),
      nodeId: 'first',
      error: 'source unavailable',
      retryAt: new Date().toISOString(),
    });
    const candidate = await f.store.getWorkflowRun(run.id);
    if (!candidate) throw new Error('Missing source-released run');
    f.resume.mockRejectedValueOnce(new Error('setup refused'));
    await expect(f.command(candidate)).rejects.toThrow('setup refused');
    const failed = await f.store.getWorkflowRun(run.id);
    expect(failed?.status).toBe('failed');
    expect(failed?.metadata).not.toHaveProperty('source_release');
    expect(failed?.metadata).not.toHaveProperty('pause_cause');
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.destroy).not.toHaveBeenCalled();
    expect(f.suspend).not.toHaveBeenCalled();
    expect(f.overlay.contents).toBe('unapplied edits');
    expect((await f.store.listWorkflowEvents(run.id)).at(-1)?.event_type).toBe('workflow_failed');
    if (!failed) throw new Error('Missing failed run');
    await f.command(failed);
    expect(f.resume).toHaveBeenCalledTimes(2);
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect((await f.store.getWorkflowRun(run.id))?.status).toBe('completed');
  });
});

test('a restart failure allows failed nodes to execute on ordinary resume', async () => {
  await fixture(async f => {
    const candidate = await f.paused();
    await f.store.persistWorkflowEvent({
      workflow_run_id: candidate.id,
      event_type: 'node_failed',
      step_name: 'second',
      data: { error: 'prior node failure' },
    });
    f.resume.mockRejectedValueOnce(new Error('setup refused'));
    await expect(f.command(candidate)).rejects.toThrow('setup refused');
    const failed = await f.store.getWorkflowRun(candidate.id);
    expect(failed?.status).toBe('failed');
    expect(failed?.metadata).not.toHaveProperty('pause_cause');
    expect(f.execute).not.toHaveBeenCalled();
    if (!failed) throw new Error('Missing failed run');
    await f.command(failed);
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect((await f.store.getWorkflowRun(candidate.id))?.status).toBe('completed');
    expect(
      (await f.store.listWorkflowEvents(candidate.id)).filter(
        event => event.event_type === 'node_completed' && event.step_name === 'second'
      )
    ).toHaveLength(1);
  });
});

// One signal per stage, alternating: both signals install the same handler, so each
// stage needs one interruption and each signal runs at least once.
const alternatingSignal = (index: number): 'SIGINT' | 'SIGTERM' =>
  index % 2 === 0 ? 'SIGINT' : 'SIGTERM';

for (const [index, stage] of (['admission', 'restart', 'credentials'] as const).entries()) {
  test.each([alternatingSignal(index)])(
    `resume interruption during ${stage} fails the admitted run on %s`,
    async signal => {
      await fixture(async f => {
        const candidate = await f.paused('approved');
        const baseline = process.listeners(signal);
        const entered = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        const block = async () => {
          entered.resolve();
          await finish.promise;
        };
        if (stage === 'admission') {
          const resume = f.host.engine.resume.bind(f.host.engine);
          watch(spyOn(f.host.engine, 'resume')).mockImplementationOnce(async input => {
            await block();
            return resume(input);
          });
        } else if (stage === 'restart') {
          const restart = f.resume.getMockImplementation()!;
          f.resume.mockImplementationOnce(async id => {
            await block();
            return restart(id);
          });
        } else {
          f.auth.mockImplementation(async (...args) => {
            if (typeof args[2] === 'object' && args[2]?.execContext?.kind === 'container')
              await block();
            return NO_NOTES;
          });
        }
        const pending = f.command(candidate).catch(error => error);
        try {
          await entered.promise;
          const handlers = process.listeners(signal).filter(handler => !baseline.includes(handler));
          expect(handlers).toHaveLength(1);
          handlers[0]?.(signal);
        } finally {
          finish.resolve();
        }
        const error = await pending;
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain(`Resume interrupted (${signal})`);
        expect(f.resume).toHaveBeenCalledTimes(stage === 'admission' ? 0 : 1);
        const failed = await f.store.getWorkflowRun(candidate.id);
        expect(failed?.status).toBe('failed');
        expect(
          (await f.store.listWorkflowEvents(candidate.id)).map(event => event.event_type)
        ).toContain('workflow_failed');
        expect(f.overlay.contents).toBe('unapplied edits');
        expect(f.destroy).not.toHaveBeenCalled();
        expect(f.suspend).toHaveBeenCalledTimes(stage === 'admission' ? 0 : 1);
        expect(f.apply).not.toHaveBeenCalled();
        expect(f.accepted).not.toHaveBeenCalled();
        expect(f.execute).not.toHaveBeenCalled();
        expect(process.listeners(signal)).toEqual(baseline);
        f.auth.mockResolvedValue(NO_NOTES);
        if (!failed) throw new Error('Missing failed run');
        await f.command(failed);
        expect(f.apply).toHaveBeenCalledTimes(1);
      });
    }
  );
}

test.each(['before its first node', 'during a node'] as const)(
  'a signal %s fails the admitted run under its claim',
  async moment => {
    await fixture(async f => {
      const candidate = await f.paused();
      const baseline = process.listeners('SIGTERM');
      const exited = Promise.withResolvers<void>();
      watch(spyOn(process, 'exit')).mockImplementation((() => exited.resolve()) as never);
      const fail = watch(spyOn(f.store, 'failWorkflowRun'));
      const interrupt = async () => {
        const handlers = process
          .listeners('SIGTERM')
          .filter(handler => !baseline.includes(handler));
        expect(handlers).toHaveLength(1);
        handlers[0]?.('SIGTERM');
        await exited.promise;
      };
      if (moment === 'during a node') {
        const execute = f.execute.getMockImplementation()!;
        f.execute.mockImplementationOnce(async (...args) => {
          await interrupt();
          return execute(...args);
        });
      } else {
        const resume = f.host.engine.resume.bind(f.host.engine);
        watch(spyOn(f.host.engine, 'resume')).mockImplementationOnce(input =>
          resume({
            ...input,
            prepareExecution: async run => {
              const prepared = await input.prepareExecution!(run);
              await interrupt();
              return prepared;
            },
          })
        );
      }
      // The process exits before the execution settles, so nothing waits for the command.
      void f.command(candidate).catch(() => undefined);
      await exited.promise;
      const claim = fail.mock.calls[0]?.[2]?.expectedExecutionClaim;
      expect(typeof claim).toBe('string');
      expect(claim).not.toBe(executionClaim(candidate.metadata));
      expect(fail.mock.calls[0]?.[2]).toMatchObject({ exitReason: 'process_terminated' });
      expect((await f.store.getWorkflowRun(candidate.id))?.status).toBe('failed');
    });
  }
);

test('a held write-back claim with no recorded outcome fails the run and keeps the overlay', async () => {
  await fixture(async f => {
    const candidate = await f.paused('approved');
    // The state a crash between claiming the apply and recording its outcome leaves.
    expect(await f.store.claimWriteback(candidate.id)).toEqual({ claimed: true });
    await f.command(candidate).catch((e: unknown) => e);
    const failed = await f.store.getWorkflowRun(candidate.id);
    expect(failed?.status).toBe('failed');
    expect(failed?.metadata.writeback_resolved).toBeUndefined();
    expect(failed?.metadata.pending_writeback).toEqual(candidate.metadata.pending_writeback);
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.discard).not.toHaveBeenCalled();
    expect(f.destroy).not.toHaveBeenCalled();
    expect(f.overlay.contents).toBe('unapplied edits');
    if (!failed) throw new Error('Missing failed run');
    await f.command(failed).catch((e: unknown) => e);
    expect((await f.store.getWorkflowRun(candidate.id))?.status).toBe('failed');
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.destroy).not.toHaveBeenCalled();
  });
});

test('prepared context rejection retains the resumed overlay for retry', async () => {
  await fixture(async f => {
    const candidate = await f.paused();
    const resume = f.host.engine.resume.bind(f.host.engine);
    watch(spyOn(f.host.engine, 'resume')).mockImplementationOnce(async input => {
      const prepare = input.prepareExecution;
      if (!prepare) throw new Error('Expected deferred preparation');
      return resume({
        ...input,
        prepareExecution: async run => {
          const prepared = await prepare(run);
          return { ...prepared, options: { ...prepared.options, container: undefined } };
        },
      });
    });
    await expect(f.command(candidate)).rejects.toThrow(
      'Container execution requires a container backend context'
    );
    expect(f.resume).toHaveBeenCalledTimes(1);
    expect(f.destroy).not.toHaveBeenCalled();
    expect(f.suspend).toHaveBeenCalledTimes(1);
    expect(f.execute).not.toHaveBeenCalled();
    const failed = await f.store.getWorkflowRun(candidate.id);
    expect(failed?.status).toBe('failed');
    if (!failed) throw new Error('Missing failed run');
    await f.command(failed);
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect((await f.store.getWorkflowRun(candidate.id))?.status).toBe('completed');
  });
});

test('invalid prepared options fail the admitted run before execution', async () => {
  await fixture(async f => {
    const candidate = await f.paused();
    const options: WorkflowResumeOptions = {};
    Reflect.set(options, 'preCreatedRun', candidate);
    await expect(
      f.host.engine.resume({
        platform: new CLIAdapter(),
        conversationId: 'resume-proof',
        cwd: f.cwd,
        userMessage: '',
        run: candidate,
        legacyWorkflow: makeTestResolvedWorkflow({ name: 'resume' }),
        prepareExecution: async admitted => {
          expect(admitted.status).toBe('running');
          expect(executionClaim(admitted.metadata)).not.toBe(executionClaim(candidate.metadata));
          return { cwd: f.cwd, options };
        },
      })
    ).rejects.toThrow("Cannot supply 'preCreatedRun'");
    expect((await f.store.getWorkflowRun(candidate.id))?.status).toBe('failed');
    expect((await f.store.listWorkflowEvents(candidate.id)).at(-1)?.event_type).toBe(
      'workflow_failed'
    );
    expect(f.execute).not.toHaveBeenCalled();
  });
});

test.each(['execContext', 'container', 'both'] as const)(
  'preparation validates the returned container context (%s)',
  async field => {
    await fixture(async f => {
      const candidate = await f.paused(field === 'both' ? 'approved' : undefined);
      const container = {
        envId: f.envId,
        writeBack: 'auto' as const,
        backend: {
          suspend: f.suspend,
          prepareSuspend: async () => async () => undefined,
          finalize: async () => ({ requiresApproval: false }),
          finalizeForApproval: async () => ({
            requiresApproval: false,
            reviewDigest: 'summary-digest',
          }),
          applyChanges: f.apply,
          discardChanges: f.discard,
          destroy: f.destroy,
        },
      };
      const callerApply = mock(async () => ({
        filesApplied: 0,
        filesDeleted: 0,
        warnings: [],
      }));
      const pending = f.host.engine.resume({
        platform: new CLIAdapter(),
        conversationId: 'resume-proof',
        cwd: f.cwd,
        userMessage: '',
        run: candidate,
        legacyWorkflow: makeTestResolvedWorkflow({
          name: 'resume',
          nodes: [{ id: 'second', bash: 'echo second' }],
        }),
        options: {
          execContext: { kind: 'container', containerId: 'old-container' },
          container: {
            ...container,
            backend: { ...container.backend, applyChanges: callerApply },
          },
        },
        prepareExecution: async () => ({
          cwd: f.cwd,
          options: {
            ...(field !== 'container'
              ? { execContext: { kind: 'container' as const, containerId: 'restarted' } }
              : {}),
            ...(field !== 'execContext' ? { container } : {}),
          },
        }),
      });
      if (field === 'both') {
        const admission = await pending;
        expect(await admission.settled).toMatchObject({ success: true });
        expect(f.execute).not.toHaveBeenCalled();
        expect(f.apply).toHaveBeenCalledTimes(1);
        expect(f.apply).toHaveBeenCalledWith(f.envId, 'reviewed-digest');
        expect((await f.store.getWorkflowRun(candidate.id))?.metadata.writeback_outcome).toBe(
          'applied'
        );
      } else {
        await expect(
          pending.then(async admission => {
            await admission.settled;
            return admission;
          })
        ).rejects.toThrow(
          field === 'execContext'
            ? 'Container execution requires a container backend context'
            : 'Container backend requires a container execution context'
        );
        expect((await f.store.getWorkflowRun(candidate.id))?.status).toBe('failed');
        expect((await f.store.listWorkflowEvents(candidate.id)).at(-1)?.event_type).toBe(
          'workflow_failed'
        );
        expect(f.execute).not.toHaveBeenCalled();
        expect(f.apply).not.toHaveBeenCalled();
      }
      expect(callerApply).not.toHaveBeenCalled();
      expect(f.discard).not.toHaveBeenCalled();
      expect(f.suspend).not.toHaveBeenCalled();
    });
  }
);

test('resumed backend owns both executor and foreground image release', async () => {
  await fixture(async f => {
    const run = await f.paused();
    f.node.buildsImage = true;
    await f.command(run);
    expect(f.releaseImages.mock.calls).toEqual([
      [run.id, f.envId],
      [run.id, f.envId],
    ]);
    expect(f.defaultRelease).not.toHaveBeenCalled();
    expect(f.destroy).toHaveBeenCalledTimes(1);
  });
});

test('backend image cleanup failure still fails a successful foreground resume', async () => {
  const failure = new Error('owner cleanup failed');
  await fixture(async f => {
    const run = await f.paused();
    f.node.buildsImage = true;
    f.releaseImages.mockRejectedValue(failure);
    const error = await f.command(run).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ cause: failure });
    expect((await f.store.getWorkflowRun(run.id))?.status).toBe('completed');
    expect(f.defaultRelease).not.toHaveBeenCalled();
  });
});

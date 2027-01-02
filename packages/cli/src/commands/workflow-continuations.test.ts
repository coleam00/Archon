import { afterAll, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { makeTestResolvedWorkflow } from '@archon/workflows/test-utils';
import type { NativeScheduleConfig } from '../triggers/native-schedule';
import {
  wakeLastPassPath,
  writeWakeLastPass,
  type WakeLastPass,
} from '@archon/core/workflows/wake-last-pass';
import type { InstalledJob } from '../triggers/native-schedule';
import type { WakeObservation } from './wake-event-set';
import { archonCliInvocation } from '@archon/paths/cli-command';
import { installationOf } from '../utils/cli-program-arguments';
function makeTestWorkflowRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    origin: { conversationId: 'conv' },
    id: 'run',
    workflow_name: 'test',
    conversation_id: 'conv',
    parent_conversation_id: null,
    codebase_id: null,
    status: 'paused',
    outcome: null,
    completed_outcome: null,
    user_message: 'test',
    metadata: {},
    active_phase_started_at: null,
    started_at: new Date(),
    completed_at: null,
    last_activity_at: null,
    working_path: '/tmp',
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
    ...overrides,
  };
}

const workflow = makeTestResolvedWorkflow({ name: 'test' });
const output: unknown[] = [];
const NOT_ACCEPTED = {
  kind: 'refused',
  refusal: { kind: 'already_continuing', message: 'Run is already continuing.' },
} as const;
const scan = mock<
  typeof import('@archon/core/workflows/continuation-resume').wakeDueWorkflowContinuations
>(async () => []);
const resume = mock<
  typeof import('@archon/core/workflows/continuation-host').resumeWorkflowContinuation
>(async () => NOT_ACCEPTED);
const getRun = mock(async () => makeTestWorkflowRun());
const install = mock(async (_config: NativeScheduleConfig) => ({
  path: 'installed',
  log: 'log',
}));
const remove = mock(async (_target: { id: string }) => true);
mock.module('@archon/core/workflows/continuation-host', () => ({
  resumeWorkflowContinuation: resume,
}));
// A pass whose continuations `scan` answers for, and whose questions `expiry` does.
const expiry = mock<
  () => Pick<import('@archon/core/workflows/wake-pass').WakePass, 'expired' | 'expiryErrors'>
>(() => ({ expired: [], expiryErrors: [] }));
mock.module('@archon/core/workflows/wake-pass', () => ({
  runWakePass: (async (...args) => ({
    ...expiry(),
    scan: await scan(...args).then(
      outcomes => ({ outcomes }),
      (error: unknown) => ({ error })
    ),
  })) satisfies typeof import('@archon/core/workflows/wake-pass').runWakePass,
}));
const drain = mock<
  typeof import('@archon/core/workflows/resource-start-host').drainResourceStartHost
>(async () => undefined);
const realResourceStartHost = await import('@archon/core/workflows/resource-start-host');
// Taken before the module is mocked: the mock replaces the namespace's binding too.
const realDrain = realResourceStartHost.drainResourceStartHost;
mock.module('@archon/core/workflows/resource-start-host', () => ({
  ...realResourceStartHost,
  drainResourceStartHost: drain,
}));
const spawnAdmitted = mock<typeof import('../utils/spawn-admitted').spawnAdmitted>(
  async () => null
);
mock.module('../utils/spawn-admitted', () => ({ spawnAdmitted }));
const getStartReceipt = mock(async (id: string) => ({
  // The second binding was recorded as unmatched: no host, nothing started.
  bindings: id === 'woken' ? [{ hostId: 'build-host' }, { hostId: null }] : [],
  damagedBindings: id === 'damaged' ? [{ bindingId: 'b', error: 'binding b does not read' }] : [],
}));
const host = {
  deps: { store: { getWorkflowRun: getRun, getStartReceipt } },
} as unknown as import('@archon/core/workflows/host-store').WorkflowHost;
const writeStdout = mock(async (value: string) => {
  output.push(JSON.parse(value));
});
const realStdout = { ...(await import('../utils/stdout')) };
mock.module('../utils/stdout', () => ({
  ...realStdout,
  writeStdout,
  writeNdjsonLine: (value: unknown) => realStdout.writeNdjsonLine(value, writeStdout),
}));
const realNativeSchedule = await import('../triggers/native-schedule');
let fingerprint: string | undefined = 'engine';
const realEngineFingerprint = await import('@archon/paths/engine-fingerprint');
mock.module('@archon/paths/engine-fingerprint', () => ({
  ...realEngineFingerprint,
  engineFingerprint: () => fingerprint,
  recordLoadedEngine: () => undefined,
  engineChangedSinceLoad: () => false,
}));
const inspect = mock(
  async (_target?: {
    id: string;
  }): Promise<Awaited<ReturnType<typeof realNativeSchedule.inspectNativeSchedule>> | undefined> =>
    undefined
);
const NO_EXECUTABLE = { intervalSeconds: 5, executable: null, executableMissing: false } as const;
/** The wake job's definition file a watch follows; none unless a test installs one. */
let wakeJobDefinition: string | undefined;
/** What the installed wake job's definition records; nothing unless a test says. */
let installedJob: InstalledJob | undefined;
/** The launch key the installed definition carries. */
const JOB_KEY = 'com.archon.trigger.workflow-wake-test:key';
const { SCHEDULE_KEY_ENV } = realNativeSchedule;
mock.module('../triggers/native-schedule', () => ({
  ...realNativeSchedule,
  installNativeSchedule: install,
  removeNativeSchedule: remove,
  inspectNativeSchedule: inspect,
  inspectInstalledSchedule: async (target: { id: string }) => {
    const status = await inspect(target);
    return status && { status, job: installedJob };
  },
  nativeScheduleDefinition: () => wakeJobDefinition,
  installedScheduleKey: async () => (wakeJobDefinition === undefined ? undefined : JOB_KEY),
}));

/** Installs `definition` as the wake job and starts the next watch as that definition does. */
function startedByJob(definition: string): void {
  wakeJobDefinition = definition;
  process.env[SCHEDULE_KEY_ENV] = JOB_KEY;
}

// A watch runs run-file retention beside its passes; off unless a test turns it on.
const retentionPass = mock<
  typeof import('@archon/core/services/cleanup/run-retention').runConfiguredRetention
>(async () => undefined);
mock.module('@archon/core/services/cleanup/run-retention', () => ({
  runRetentionPass: mock(),
  runConfiguredRetention: retentionPass,
}));

/** The command reads the host platform, which picks the default interval. */
async function onPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return await run();
  } finally {
    if (original) Object.defineProperty(process, 'platform', original);
  }
}
import type { EventSetSnapshot } from '@archon/core/workflows/event-set';
import type { ObservingSource } from '@archon/core/workflows/source-plugins';
import { workflowContinuationCommand as continuationCommand } from './workflow-continuations';
import { recordLoadedPlugins } from '../utils/loaded-plugins';
import { wakeAdmission } from '@archon/core/workflows/continuation-resume';
import { ResourceStartDrainError } from '@archon/core/workflows/resource-start-drain-error';
import { refusedStartFields } from '@archon/workflows/refused-start';
import { writeEventFiles } from '@archon/core/workflows/event-files.test-fixture';
import { captureCommand } from '../test-support/command';
import { followedWakeJob, inputChange, lastPassRecorder } from './wake-job';
import { loadCliEnv } from '../load-cli-env';
import { setLogSink } from '@archon/paths';
import {
  WAKE_SCHEDULE_INSTALL_COMMAND,
  workflowWakeScheduleCommand,
  workflowWakeScheduleTarget,
} from './wake-schedule';
import { isolationCleanupScheduleCommand } from './isolation-schedule';

// Every pass drains the install's trigger host before the hosts it observed; pinned, so the
// observation tests can leave it out of the drains they count.
const INSTALL_HOST = 'install-host';
const savedTriggerHost = process.env.ARCHON_TRIGGER_HOST;
process.env.ARCHON_TRIGGER_HOST = INSTALL_HOST;
afterAll(() => {
  if (savedTriggerHost === undefined) delete process.env.ARCHON_TRIGGER_HOST;
  else process.env.ARCHON_TRIGGER_HOST = savedTriggerHost;
});

/** The command as a new process runs it: its plugins are recorded as it registers them. */
const workflowContinuationCommand: typeof continuationCommand = (...args) => {
  recordLoadedPlugins();
  return continuationCommand(...args);
};

/** The hosts drained other than the install's own, in order. */
const observedDrains = (): string[] =>
  drain.mock.calls.map(([drained]) => drained.hostId).filter(hostId => hostId !== INSTALL_HOST);

beforeEach(() => {
  output.length = 0;
  fingerprint = 'engine';
  retentionPass.mockReset();
  retentionPass.mockResolvedValue(undefined);
  scan.mockReset();
  scan.mockResolvedValue([]);
  resume.mockReset();
  resume.mockResolvedValue(NOT_ACCEPTED);
  getRun.mockReset();
  writeStdout.mockClear();
  install.mockClear();
  remove.mockClear();
  inspect.mockReset();
  inspect.mockResolvedValue(undefined);
  wakeJobDefinition = undefined;
  installedJob = undefined;
  // No launch key: a watch is started by hand unless a test says otherwise.
  process.env[SCHEDULE_KEY_ENV] = '';
  drain.mockReset();
  // Every pass drains the install's trigger host, which this stub store cannot serve; the test
  // of a real drain sets it.
  drain.mockResolvedValue(undefined);
  spawnAdmitted.mockReset();
  spawnAdmitted.mockResolvedValue(null);
});

test('empty wake succeeds and reports no started run', async () => {
  expect(await workflowContinuationCommand(host, { json: true })).toBe(0);
  expect(output).toEqual([
    { ok: true, action: 'wake', accepted: 0, outcomes: [], startedRuns: [] },
  ]);
  expect(scan).toHaveBeenCalledTimes(1);
  const { stdout } = await captureCommand({}, () => workflowContinuationCommand(host, {}));
  expect(stdout).toBe('wake: 0 continuation(s) accepted\n');
});

/** Each drain of `hostId` admits these starts, one after another, as the store's drain does. */
function admitOn(hostId: string, ...requestIds: string[]): void {
  drain.mockImplementation(async drained => {
    if (drained.hostId !== hostId) return;
    for (const requestId of requestIds) await drained.startAdmitted(requestId);
  });
}

test('a pass names each run its drain started, apart from the continuations', async () => {
  admitOn(INSTALL_HOST, 'run-b');
  const { status, stdout } = await captureCommand({}, () => workflowContinuationCommand(host, {}));
  expect(status).toBe(0);
  expect(stdout).toBe(
    'wake: 0 continuation(s) accepted\nwake: started run run-b on host install-host\n'
  );
  expect(await workflowContinuationCommand(host, { json: true })).toBe(0);
  expect(output).toEqual([
    {
      ok: true,
      action: 'wake',
      accepted: 0,
      outcomes: [],
      startedRuns: [{ runId: 'run-b', hostId: INSTALL_HOST }],
    },
  ]);
});

test('a start whose hand-off failed is a drain error, not a started run', async () => {
  admitOn(INSTALL_HOST, 'run-b', 'run-c');
  spawnAdmitted.mockResolvedValueOnce({ pid: 1 }).mockRejectedValueOnce(new Error('no executor'));
  expect(await workflowContinuationCommand(host, { json: true })).toBe(1);
  expect(output).toEqual([
    {
      ok: false,
      action: 'wake',
      accepted: 0,
      outcomes: [],
      startedRuns: [{ runId: 'run-b', hostId: INSTALL_HOST }],
      drainErrors: ['draining host install-host: no executor'],
    },
  ]);
});

test('a pass names the questions that expired, and one that could not expire fails it', async () => {
  const expired = [{ runId: 'run-a', workflow: 'plan', asks: 2 }];
  expiry.mockReturnValueOnce({ expired, expiryErrors: [] });
  expect(await workflowContinuationCommand(host, { json: true })).toBe(0);
  const expiryErrors = ['disk full'];
  expiry.mockReturnValueOnce({ expired: [], expiryErrors });
  expect(await workflowContinuationCommand(host, { json: true })).toBe(1);
  expect(output).toMatchObject([
    { ok: true, expired },
    { ok: false, expiryErrors },
  ]);
});

test('a pass whose scan throws still names the run its drain started', async () => {
  admitOn(INSTALL_HOST, 'run-b');
  scan.mockRejectedValueOnce(new Error('database unavailable'));
  expect(await workflowContinuationCommand(host, { json: true })).toBe(1);
  expect(output).toEqual([
    {
      ok: false,
      action: 'wake',
      error: 'database unavailable',
      startedRuns: [{ runId: 'run-b', hostId: INSTALL_HOST }],
    },
  ]);
});

test('reports refusal, deferral and settlement failures instead of admission-only success', async () => {
  scan.mockResolvedValue([
    { runId: 'refused', kind: 'unavailable', reason: 'container' },
    { runId: 'defer', kind: 'not-accepted', deferError: new Error('database unavailable') },
    {
      runId: 'execute',
      kind: 'accepted',
      run: makeTestWorkflowRun(),
      workflow,
      settled: Promise.resolve({ success: false, error: 'bash failed' }),
    },
  ]);
  expect(await workflowContinuationCommand(host, { json: true })).toBe(1);
  expect(output[0]).toMatchObject({
    ok: false,
    accepted: 1,
    outcomes: [
      { runId: 'refused', reason: 'container' },
      { runId: 'defer', deferError: 'database unavailable' },
      { runId: 'execute', status: 'failed', error: 'bash failed' },
    ],
  });
});

test('a handed-off continuation is reported with its observed status, not as completed', async () => {
  scan.mockResolvedValue([
    {
      runId: 'live',
      kind: 'accepted',
      run: makeTestWorkflowRun(),
      workflow,
      settled: Promise.resolve({
        success: true,
        handedOff: true,
        workflowRunId: 'live',
        observedStatus: 'running',
      }),
    },
    {
      runId: 'gone',
      kind: 'accepted',
      run: makeTestWorkflowRun(),
      workflow,
      settled: Promise.resolve({
        success: false,
        handedOff: true,
        workflowRunId: 'gone',
        observedStatus: 'cancelled',
        error: 'run was cancelled',
      }),
    },
  ]);
  expect(await workflowContinuationCommand(host, { json: true })).toBe(1);
  expect(output[0]).toMatchObject({
    ok: false,
    outcomes: [
      { runId: 'live', status: 'handed_off', observedStatus: 'running' },
      { runId: 'gone', status: 'failed', error: 'run was cancelled' },
    ],
  });
});

test('a continuation ended by its own cancel node is reported as cancelled_by_node and the pass succeeds', async () => {
  scan.mockResolvedValue([
    {
      runId: 'halted',
      kind: 'accepted',
      run: makeTestWorkflowRun(),
      workflow,
      settled: Promise.resolve({
        success: true,
        workflowRunId: 'halted',
        cancelledByNode: { nodeId: 'stop', reason: 'rejected' },
      }),
    },
  ]);
  expect(await workflowContinuationCommand(host, { json: true })).toBe(0);
  expect(output[0]).toMatchObject({
    ok: true,
    outcomes: [
      {
        runId: 'halted',
        status: 'cancelled_by_node',
        cancelledByNode: { nodeId: 'stop', reason: 'rejected' },
      },
    ],
  });
});

test('a continuation refused for capacity is reported as what it is and the pass succeeds', async () => {
  scan.mockResolvedValue([
    {
      runId: 'full',
      kind: 'waiting_for_capacity',
      blocker: { kind: 'run', id: 'holder' },
      message: 'busy',
    },
    {
      runId: 'quota',
      kind: 'resource_busy',
      blocker: { kind: 'request', id: 'queued' },
      refusal: 'failed',
      message: 'busy',
    },
  ]);
  expect(await workflowContinuationCommand(host, { json: true })).toBe(0);
  expect(output[0]).toMatchObject({
    ok: true,
    accepted: 0,
    outcomes: [
      { runId: 'full', kind: 'waiting_for_capacity', blocker: { id: 'holder' } },
      { runId: 'quota', kind: 'resource_busy', refusal: 'failed', blocker: { id: 'queued' } },
    ],
  });
});

test('watch drains accepted segments on shutdown', async () => {
  let finish!: (value: { success: true; workflowRunId: string }) => void;
  const settled = new Promise<{ success: true; workflowRunId: string }>(resolve => {
    finish = resolve;
  });
  scan.mockImplementationOnce(async () => {
    process.emit('SIGTERM');
    return [{ runId: 'running', kind: 'accepted', run: makeTestWorkflowRun(), workflow, settled }];
  });
  let done = false;
  const command = workflowContinuationCommand(host, { json: true, watch: true }).then(result => {
    done = true;
    return result;
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(done).toBe(false);
  finish({ success: true, workflowRunId: 'running' });
  expect(await command).toBe(0);
  expect(scan).toHaveBeenCalledTimes(1);
  expect(output[0]).toMatchObject({ outcomes: [{ status: 'completed' }] });
});

test('schedule validates intervals and removes the exact installed identity', () =>
  onPlatform('darwin', async () => {
    for (const interval of ['0', '-1', '1.5', 'no']) {
      expect(
        await workflowWakeScheduleCommand(['schedule', 'install'], {
          json: true,
          interval,
        })
      ).toBe(1);
    }
    expect(install).not.toHaveBeenCalled();
    expect(
      await workflowWakeScheduleCommand(['schedule', 'install'], {
        json: true,
        interval: '10',
      })
    ).toBe(0);
    expect(await workflowWakeScheduleCommand(['schedule', 'remove'], { json: true })).toBe(0);
    const config = install.mock.calls[0]?.[0];
    expect(remove.mock.calls[0]?.[0].id).toBe(config?.id);
    expect(config).toMatchObject({
      id: expect.stringContaining('workflow-wake-'),
      schedule: { intervalSeconds: 10, runAtLoad: true },
      output: 'discard',
      programArguments: expect.arrayContaining(['workflow', 'wake', '--watch', '--json']),
    });
  }));

test('schedule installation failure is reported with a nonzero exit', () =>
  onPlatform('darwin', async () => {
    install.mockRejectedValueOnce(new Error('service not registered'));
    expect(await workflowWakeScheduleCommand(['schedule', 'install'], { json: true })).toBe(1);
    expect(output[0]).toMatchObject({ ok: false, error: 'service not registered' });
  }));

test('schedule installation beside a job that differs is refused', () =>
  onPlatform('darwin', async () => {
    install.mockRejectedValueOnce(
      new realNativeSchedule.ScheduleDiffersError('another job is installed')
    );
    await expect(
      workflowWakeScheduleCommand(['schedule', 'install'], { json: true })
    ).rejects.toMatchObject({
      refusal: { code: 'schedule_differs', message: 'another job is installed' },
      print: { beside: { action: 'wake' } },
    });
  }));

test('schedule installs on Windows with a one-minute default and status reports the job', () =>
  onPlatform('win32', async () => {
    expect(await workflowWakeScheduleCommand(['schedule', 'status'], { json: true })).toBe(0);
    expect(output.at(-1)).toEqual({ ok: true, action: 'wake schedule status', installed: false });

    expect(await workflowWakeScheduleCommand(['schedule', 'install'], { json: true })).toBe(0);
    expect(install.mock.calls[0]?.[0].schedule.intervalSeconds).toBe(60);
    inspect.mockResolvedValue({
      path: 'installed',
      registered: false,
      log: 'log',
      lastRunAt: null,
      intervalSeconds: 60,
      executable: null,
      executableMissing: false,
    });
    expect(await workflowWakeScheduleCommand(['schedule', 'status'], { json: true })).toBe(0);
    expect(output.at(-1)).toEqual({
      ok: true,
      action: 'wake schedule status',
      installed: true,
      path: 'installed',
      registered: false,
      intervalSeconds: 60,
      executable: null,
      executableMissing: false,
      passesHere: null,
    });
  }));

test('schedule status reports the installed interval and executable, and repairs by remove then install', () =>
  onPlatform('darwin', async () => {
    const executable = '/opt/homebrew/Cellar/archon/1.0/bin/archon';
    const job = (state: { registered: boolean; executableMissing: boolean }) => ({
      path: 'installed',
      log: 'log',
      lastRunAt: null,
      intervalSeconds: 30,
      executable,
      ...state,
    });
    const statusText = async (): Promise<string> => {
      let text = '';
      writeStdout.mockImplementationOnce(async value => {
        text = value;
      });
      expect(await workflowWakeScheduleCommand(['schedule', 'status'], {})).toBe(0);
      return text;
    };
    const remove = 'archon workflow wake schedule remove';
    const install = `${WAKE_SCHEDULE_INSTALL_COMMAND} --interval 30`;

    inspect.mockResolvedValue(job({ registered: true, executableMissing: true }));
    expect(await workflowWakeScheduleCommand(['schedule', 'status'], { json: true })).toBe(0);
    expect(output.at(-1)).toMatchObject({
      intervalSeconds: 30,
      executable,
      executableMissing: true,
    });
    const missing = await statusText();
    expect(missing.indexOf(executable)).toBeLessThan(missing.indexOf(remove));
    expect(missing.indexOf(remove)).toBeLessThan(missing.indexOf(install));

    // Install refuses to replace a definition that differs, so an unloaded job is repaired
    // by remove, then install, as well.
    inspect.mockResolvedValue(job({ registered: false, executableMissing: false }));
    const unloaded = await statusText();
    expect(unloaded).not.toContain(executable);
    expect(unloaded.indexOf(remove)).toBeGreaterThan(-1);
    expect(unloaded.indexOf(remove)).toBeLessThan(unloaded.indexOf(install));

    inspect.mockResolvedValue(job({ registered: true, executableMissing: false }));
    const healthy = await statusText();
    expect(healthy).toContain('30s');
    expect(healthy).not.toContain(remove);
  }));

test.each([
  ['removed', 'job_removed'],
  ['removed and installed again before the next pass', 'job_replaced'],
])('a watch following the wake job stops once the job is %s', async (what, reason) => {
  const directory = await mkdtemp(join(tmpdir(), 'archon-wake-job-'));
  try {
    const definition = join(directory, 'job.plist');
    startedByJob(definition);
    await writeFile(definition, 'job');
    // Installed a while ago, as a job the watch follows always is.
    await utimes(definition, new Date(0), new Date(0));
    scan.mockImplementationOnce(async () => {
      await unlink(definition);
      // The same contents at the same path: only the file's identity tells them apart.
      if (reason === 'job_replaced') await writeFile(definition, 'job');
      return [];
    });
    // Ends the loop if the check misses the change, so the failure is an assertion, not a hang.
    scan.mockImplementationOnce(async () => {
      process.emit('SIGTERM');
      return [];
    });
    await withoutSleeps(async () => {
      expect(
        await workflowContinuationCommand(host, {
          json: true,
          watch: true,
        })
      ).toBe(0);
    });
    expect(scan, what).toHaveBeenCalledTimes(1);
    expect(output.at(-1)).toEqual({ ok: true, action: 'wake', stop: reason, path: definition });
  } finally {
    await removeTempTree(directory);
  }
});

/** Runs `body` with ARCHON_HOME and ARCHON_WEBHOOK_SOURCES set, restoring both after. */
async function withHome<T>(
  home: string,
  sources: string | undefined,
  body: () => Promise<T>
): Promise<T> {
  const saved = {
    home: process.env.ARCHON_HOME,
    sources: process.env.ARCHON_WEBHOOK_SOURCES,
  };
  process.env.ARCHON_HOME = home;
  if (sources === undefined) delete process.env.ARCHON_WEBHOOK_SOURCES;
  else process.env.ARCHON_WEBHOOK_SOURCES = sources;
  try {
    return await body();
  } finally {
    if (saved.home === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = saved.home;
    if (saved.sources === undefined) delete process.env.ARCHON_WEBHOOK_SOURCES;
    else process.env.ARCHON_WEBHOOK_SOURCES = saved.sources;
  }
}

/** Sleeps end at once, so a watch loop runs its passes back to back. */
async function withoutSleeps<T>(body: () => Promise<T>): Promise<T> {
  const originalTimeout = globalThis.setTimeout;
  const timers: {
    setTimeout(callback: () => void, delay?: number): ReturnType<typeof setTimeout>;
  } = globalThis;
  const timer = spyOn(timers, 'setTimeout').mockImplementation((callback: () => void) =>
    originalTimeout(callback, 0)
  );
  try {
    return await body();
  } finally {
    timer.mockRestore();
  }
}

/** Lets other work run until `met`, for at most a second. */
async function until(met: () => boolean): Promise<void> {
  for (const end = Date.now() + 1_000; !met() && Date.now() < end; ) await Bun.sleep(0);
}

test('the wake job names no sources file, whatever the installing shell names', () =>
  onPlatform('win32', async () => {
    const home = await mkdtemp(join(tmpdir(), 'archon-wake-sources-'));
    try {
      await withHome(home, '/srv/sources.json', async () => {
        expect(await workflowWakeScheduleCommand(['schedule', 'install'], { json: true })).toBe(0);
      });
      expect(install.mock.calls[0]?.[0].programArguments.slice(-4)).toEqual([
        'workflow',
        'wake',
        '--watch',
        '--json',
      ]);
    } finally {
      await removeTempTree(home);
    }
  }));

test('a watch following the wake job records its last pass, and status reports a failure', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-wake-last-pass-')));
  // The job, and the watch it starts, run under a link to the home; status and remove are
  // run under another spelling of it, and must reach the same job and record.
  const home = join(root, 'home');
  const link = join(root, 'home-link');
  const otherSpelling = `${home}${sep}`;
  try {
    await mkdir(join(home, 'schedules'), { recursive: true });
    await symlink(home, link, 'junction');
    await withHome(link, undefined, async () => {
      expect(await workflowWakeScheduleCommand(['schedule', 'install'], { json: true })).toBe(0);
    });
    const installedId = install.mock.calls[0]?.[0].id;
    expect(installedId).toContain('workflow-wake-');
    const definition = join(home, 'schedules', 'job.xml');
    await writeFile(definition, 'job');
    await utimes(definition, new Date(0), new Date(0));
    startedByJob(definition);
    scan.mockRejectedValueOnce(new Error('database unavailable'));
    scan.mockImplementationOnce(async () => {
      process.emit('SIGTERM');
      return [];
    });
    await withHome(link, undefined, () =>
      withoutSleeps(async () => {
        expect(
          await workflowContinuationCommand(host, {
            json: true,
            watch: true,
          })
        ).toBe(0);
      })
    );
    const files = (await readdir(join(home, 'schedules'))).filter(name =>
      name.endsWith('.last-pass.json')
    );
    expect(files).toHaveLength(1);
    const recorded = JSON.parse(await readFile(join(home, 'schedules', files[0] ?? ''), 'utf8'));
    // The last pass succeeded, and the failure before it is still on record.
    expect(recorded).toMatchObject({
      ok: true,
      parts: { wake: { ok: true, errors: [] } },
      lastFailure: { errors: ['database unavailable'] },
    });

    scan.mockRejectedValueOnce(new Error('database unavailable'));
    scan.mockImplementationOnce(async () => {
      process.emit('SIGTERM');
      throw new Error('database unavailable');
    });
    await withHome(link, undefined, () =>
      withoutSleeps(async () => {
        await workflowContinuationCommand(host, {
          json: true,
          watch: true,
        });
      })
    );
    inspect.mockResolvedValue({
      path: definition,
      registered: true,
      log: 'log',
      lastRunAt: null,
      ...NO_EXECUTABLE,
    });
    await withHome(otherSpelling, undefined, async () => {
      expect(await workflowWakeScheduleCommand(['schedule', 'status'], { json: true })).toBe(0);
    });
    expect(inspect.mock.calls.at(-1)?.[0]).toMatchObject({ id: installedId });
    expect(output.at(-1)).toMatchObject({
      installed: true,
      lastPass: { ok: false, parts: { wake: { ok: false, errors: ['database unavailable'] } } },
    });

    // remove takes the record with the job.
    await withHome(otherSpelling, undefined, async () => {
      expect(await workflowWakeScheduleCommand(['schedule', 'remove'], { json: true })).toBe(0);
    });
    expect(remove.mock.calls.at(-1)?.[0]).toMatchObject({ id: installedId });
    expect(
      (await readdir(join(home, 'schedules'))).filter(name => name.endsWith('.last-pass.json'))
    ).toEqual([]);
  } finally {
    await removeTempTree(root);
  }
});

test('cleanup schedule status and remove reach the job installed under another spelling', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-cleanup-schedule-')));
  const home = join(root, 'home');
  const link = join(root, 'home-link');
  try {
    await mkdir(home);
    await symlink(home, link, 'junction');
    await withHome(link, undefined, async () => {
      expect(await isolationCleanupScheduleCommand(['install'], { json: true })).toBe(0);
    });
    const installedId = install.mock.calls[0]?.[0].id;
    expect(installedId).toContain('isolation-cleanup-');
    inspect.mockResolvedValue({
      path: 'installed',
      registered: true,
      log: 'log',
      lastRunAt: null,
      ...NO_EXECUTABLE,
    });
    await withHome(`${home}${sep}`, undefined, async () => {
      expect(await isolationCleanupScheduleCommand(['status'], { json: true })).toBe(0);
      expect(await isolationCleanupScheduleCommand(['remove'], { json: true })).toBe(0);
    });
    expect(inspect.mock.calls.at(-1)?.[0]).toMatchObject({ id: installedId });
    expect(remove.mock.calls.at(-1)?.[0]).toMatchObject({ id: installedId });
    expect(output.slice(-2)).toMatchObject([{ installed: true }, { removed: true }]);
  } finally {
    await removeTempTree(root);
  }
});

test('the wake and cleanup jobs start in the resolved home, whatever its spelling', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-schedule-cwd-')));
  const home = join(root, 'home');
  try {
    await mkdir(home);
    // A spelling no scheduler can enter as written: `missing` does not exist.
    const spelling = `${root}${sep}missing${sep}..${sep}home`;
    await withHome(spelling, undefined, async () => {
      expect(await workflowWakeScheduleCommand(['schedule', 'install'], { json: true })).toBe(0);
      expect(await isolationCleanupScheduleCommand(['install'], { json: true })).toBe(0);
    });
    expect(install.mock.calls.map(([config]) => config.workingDirectory)).toEqual([home, home]);
    // The job records the resolved home, as every process on the install reads it.
    expect(install.mock.calls.map(([config]) => config.archonHome)).toEqual([home, home]);
  } finally {
    await removeTempTree(root);
  }
});

test('the last-pass recorder writes one record at a time, each with the parts it saw', async () => {
  const home = await mkdtemp(join(tmpdir(), 'archon-wake-last-pass-queue-'));
  try {
    const definition = join(home, 'job.xml');
    await writeFile(definition, 'job');
    await utimes(definition, new Date(0), new Date(0));
    startedByJob(definition);
    const job = await withHome(home, undefined, async () => followedWakeJob(true, undefined));
    expect(job).toBeDefined();
    const started: WakeLastPass[] = [];
    const firstStarted = Promise.withResolvers<void>();
    const firstHeld = Promise.withResolvers<void>();
    const record = lastPassRecorder(job, async (_path, pass) => {
      started.push(pass);
      if (started.length > 1) return;
      firstStarted.resolve();
      await firstHeld.promise;
    });

    const first = record('wake', false, ['database unavailable']);
    const second = record('retention', true, []);
    const third = record('wake', true, []);
    // The first write starts only after the recorder reads the earlier record, a file read
    // of unknown length, so wait for it rather than for a tick. While it is held, the others
    // wait their turn rather than start beside it.
    await firstStarted.promise;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(started).toHaveLength(1);
    firstHeld.resolve();
    await Promise.all([first, second, third]);

    expect(started.map(pass => [pass.ok, Object.keys(pass.parts).sort()])).toEqual([
      [false, ['wake']],
      [false, ['retention', 'wake']],
      [true, ['retention', 'wake']],
    ]);
    // Each queued record keeps the entries its `ok` was computed from, not a later pass's.
    expect(started[0]?.parts.wake?.ok).toBe(false);
    expect(started[1]?.parts.wake?.ok).toBe(false);
    expect(started[2]?.parts.wake?.ok).toBe(true);
  } finally {
    await removeTempTree(home);
  }
});

test('a watch runs run-file retention at its start and again after each interval, recording each pass', async () => {
  const home = await mkdtemp(join(tmpdir(), 'archon-wake-retention-'));
  try {
    await mkdir(join(home, 'schedules'));
    const definition = join(home, 'schedules', 'job.xml');
    await writeFile(definition, 'job');
    await utimes(definition, new Date(0), new Date(0));
    startedByJob(definition);
    const report = (failed: { runId: string; path: string; error: string }[]) => ({
      days: 14,
      applied: true,
      projects: [
        {
          root: '/r',
          runs: 1,
          bytes: 10,
          byKind: { artifacts: 10, logs: 0, source: 0 },
          runPaths: [],
          sourceEntries: [],
        },
      ],
      kept: [{ runId: 'run-linked', reason: 'shared_database' as const }],
      failed,
      unlocated: [{ runId: 'run-legacy', reason: 'no_storage_root' as const }],
      events: { removed: 7 },
    });
    const stores: unknown[] = [];
    // The first pass fails a path; the second, after the interval, is clean.
    retentionPass.mockImplementationOnce(async storeOf => {
      stores.push(await storeOf());
      return report([{ runId: 'run-1', path: '/r/logs/x.jsonl', error: 'EACCES' }]);
    });
    retentionPass.mockImplementationOnce(async storeOf => {
      stores.push(await storeOf());
      process.emit('SIGTERM');
      return report([]);
    });
    // The retention interval is held until the test releases it; every other sleep (the
    // wake loop's 5 s) ends at once, so a retention loop that did not wait would pass again.
    const intervalMs = 2 * 3_600_000;
    const held = Promise.withResolvers<() => void>();
    const originalTimeout = globalThis.setTimeout;
    const timers: {
      setTimeout(callback: () => void, delay?: number): ReturnType<typeof setTimeout>;
    } = globalThis;
    const timer = spyOn(timers, 'setTimeout').mockImplementation((callback, delay) => {
      if (delay === intervalMs) {
        held.resolve(callback);
        return originalTimeout(() => undefined, 0);
      }
      return originalTimeout(callback, 0);
    });
    const savedInterval = process.env.CLEANUP_INTERVAL_HOURS;
    process.env.CLEANUP_INTERVAL_HOURS = '2';
    // Stops the watch on its own well before the test deadline if the second pass never
    // comes, so a missing pass fails on the count below rather than on a timeout.
    const guard = originalTimeout(() => process.emit('SIGTERM'), 1_500);
    let watching: Promise<number> | undefined;
    try {
      await withHome(home, undefined, async () => {
        watching = workflowContinuationCommand(host, {
          json: true,
          watch: true,
        });
        // A loop that never waits ends the watch (its second pass stops it) before any hold.
        const release = await Promise.race([held.promise, watching.then(() => undefined)]);
        expect(release).toBeDefined();
        // Many wake passes run while the interval is pending; retention does not.
        for (let tick = 0; tick < 20; tick++) await new Promise(resolve => setImmediate(resolve));
        expect(retentionPass).toHaveBeenCalledTimes(1);
        release?.();
        expect(await watching).toBe(0);
      });
    } finally {
      // Whatever failed above, the watcher is stopped and has shut down before the next test.
      process.emit('SIGTERM');
      await watching;
      clearTimeout(guard);
      timer.mockRestore();
      if (savedInterval === undefined) delete process.env.CLEANUP_INTERVAL_HOURS;
      else process.env.CLEANUP_INTERVAL_HOURS = savedInterval;
    }
    expect(retentionPass).toHaveBeenCalledTimes(2);
    expect(stores).toEqual([host.deps.store, host.deps.store]);
    const record = (await readdir(join(home, 'schedules'))).find(name =>
      name.endsWith('.last-pass.json')
    );
    const recorded = JSON.parse(await readFile(join(home, 'schedules', record ?? ''), 'utf8'));
    // The installed job keeps no output, so the record carries what the pass did.
    expect(recorded.parts.retention).toMatchObject({
      ok: true,
      errors: [],
      runs: 1,
      bytes: 10,
      kept: [{ runId: 'run-linked', reason: 'shared_database' }],
      unlocated: [{ runId: 'run-legacy', reason: 'no_storage_root' }],
      events: 7,
    });
    expect(recorded.lastFailure.errors).toEqual([expect.stringContaining('/r/logs/x.jsonl')]);
  } finally {
    await removeTempTree(home);
  }
});

test('a one-shot wake runs no retention pass', async () => {
  expect(await workflowContinuationCommand(host, { json: true })).toBe(0);
  expect(retentionPass).not.toHaveBeenCalled();
});

test('a watch the job started that fails before its first pass records the failure', async () => {
  const home = await mkdtemp(join(tmpdir(), 'archon-wake-start-failure-'));
  try {
    await mkdir(join(home, 'schedules'));
    const definition = join(home, 'schedules', 'job.xml');
    await writeFile(definition, 'job');
    startedByJob(definition);
    await withHome(home, undefined, async () => {
      expect(
        await workflowContinuationCommand(host, { json: true, watch: true }, () =>
          Promise.reject(new Error('sources file is not valid JSON'))
        )
      ).toBe(1);
    });
    const record = (await readdir(join(home, 'schedules'))).find(name =>
      name.endsWith('.last-pass.json')
    );
    expect(JSON.parse(await readFile(join(home, 'schedules', record ?? ''), 'utf8'))).toMatchObject(
      {
        ok: false,
        lastFailure: { errors: ['sources file is not valid JSON'] },
      }
    );
  } finally {
    await removeTempTree(home);
  }
});

test.each([
  { watch: false, record: 'waker-once.last-pass.json' },
  { watch: true, record: 'waker-watch.last-pass.json' },
])(
  'a wake no job started records its wake part in its own kind of record (watch: $watch)',
  async ({ watch, record }) => {
    const home = await mkdtemp(join(tmpdir(), 'archon-wake-no-job-'));
    try {
      // A watch ends after its first pass.
      if (watch)
        scan.mockImplementationOnce(async () => {
          process.emit('SIGTERM');
          return [];
        });
      await withHome(home, undefined, () =>
        withoutSleeps(async () => {
          expect(await workflowContinuationCommand(host, { json: true, watch })).toBe(0);
        })
      );
      expect(await readdir(join(home, 'schedules'))).toEqual([record]);
      const recorded = JSON.parse(await readFile(join(home, 'schedules', record), 'utf8'));
      expect(recorded).toMatchObject({ pid: process.pid, ok: true });
      expect(Object.keys(recorded.parts)).toEqual(['wake']);
    } finally {
      await removeTempTree(home);
    }
  }
);

test("status says whether the installed job's own watch passed a wake on this archon", async () => {
  const home = await mkdtemp(join(tmpdir(), 'archon-wake-status-'));
  try {
    await withHome(home, undefined, async () => {
      inspect.mockResolvedValue({
        path: 'installed',
        registered: true,
        log: 'log',
        lastRunAt: null,
        intervalSeconds: 5,
        executable: null,
        executableMissing: false,
      });
      installedJob = { archonHome: home, programArguments: archonCliInvocation(), key: JOB_KEY };
      const at = '2026-12-11T10:00:00.000Z';
      const installation = installationOf(archonCliInvocation());
      await writeWakeLastPass(wakeLastPassPath(workflowWakeScheduleTarget()), {
        at,
        pid: 7,
        ok: true,
        parts: { wake: { at, ok: true, errors: [] } },
        key: JOB_KEY,
        ...(installation ? { installation } : {}),
        revision: 'engine',
      });
      expect(await workflowWakeScheduleCommand(['schedule', 'status'], { json: true })).toBe(0);
      expect(output.at(-1)).toMatchObject({ passesHere: { pid: 7, at, ok: true } });
      // Another revision: the update that installed it has not seen the job pass on it yet.
      fingerprint = 'updated';
      expect(await workflowWakeScheduleCommand(['schedule', 'status'], { json: true })).toBe(0);
      expect(output.at(-1)).toMatchObject({ passesHere: null });
    });
  } finally {
    await removeTempTree(home);
  }
});

test('only a watch the installed definition started writes the job record, naming its writer', async () => {
  const home = await mkdtemp(join(tmpdir(), 'archon-wake-keyed-'));
  try {
    const definition = join(home, 'job.plist');
    await writeFile(definition, 'job');
    await utimes(definition, new Date(0), new Date(0));
    wakeJobDefinition = definition;
    // Each watch ends after its first pass.
    const watch = async (key: string) => {
      process.env[SCHEDULE_KEY_ENV] = key;
      scan.mockImplementationOnce(async () => {
        process.emit('SIGTERM');
        return [];
      });
      return withHome(home, undefined, () =>
        withoutSleeps(() => workflowContinuationCommand(host, { json: true, watch: true }))
      );
    };
    const records = async () => (await readdir(join(home, 'schedules'))).sort();

    // Started by hand, or by an earlier definition, with the job installed: it records apart,
    // as every waker the job did not start.
    expect(await watch('')).toBe(0);
    expect(await watch(`${JOB_KEY}-earlier`)).toBe(0);
    expect(await records()).toEqual(['waker-watch.last-pass.json']);

    expect(await watch(JOB_KEY)).toBe(0);
    const record = (await records()).find(name => name.startsWith('workflow-wake-'));
    expect(JSON.parse(await readFile(join(home, 'schedules', record ?? ''), 'utf8'))).toMatchObject(
      {
        pid: process.pid,
        key: JOB_KEY,
        revision: 'engine',
        parts: { wake: { ok: true } },
      }
    );
    // Nothing the watch starts inherits the key.
    expect(process.env[SCHEDULE_KEY_ENV]).toBeUndefined();
  } finally {
    await removeTempTree(home);
  }
});

test('a watch goes on when an event file stops loading: it says so once, records it, and says when it observes something else', async () => {
  const home = await mkdtemp(join(tmpdir(), 'archon-wake-event-fault-'));
  try {
    await mkdir(join(home, 'schedules'));
    const definition = join(home, 'schedules', 'job.xml');
    await writeFile(definition, 'job');
    await utimes(definition, new Date(0), new Date(0));
    startedByJob(definition);
    const observed = observation([]);
    const fault = { file: '/e/a.json', reason: '/e/a.json: binding.x: bad', fix: 'edit it' };
    let passes = 0;
    observed.pass.mockImplementation(async () => {
      passes += 1;
      observed.set.faults = passes === 2 || passes === 3 ? [fault] : [];
      if (passes === 4) observed.observing.push(observing('added'));
      if (passes === 5) process.emit('SIGTERM');
      return [];
    });
    await withHome(home, undefined, () =>
      withoutSleeps(async () => {
        expect(
          await workflowContinuationCommand(
            host,
            { json: true, watch: true },
            async () => observed.value
          )
        ).toBe(0);
      })
    );
    const lines = output.filter(line => (line as { action?: string }).action === 'observe');
    expect(lines).toEqual([
      { ok: false, action: 'observe', file: fault.file, error: fault.reason, fix: fault.fix },
    ]);
    expect(output.filter(line => 'observe' in (line as object))).toEqual([
      { ok: true, action: 'wake', observe: [{ source: 'github', everySeconds: 60 }] },
      {
        ok: true,
        action: 'wake',
        observe: [
          { source: 'github', everySeconds: 60 },
          { source: 'added', everySeconds: 60 },
        ],
      },
    ]);
    const record = (await readdir(join(home, 'schedules'))).find(name =>
      name.endsWith('.last-pass.json')
    );
    expect(JSON.parse(await readFile(join(home, 'schedules', record ?? ''), 'utf8'))).toMatchObject(
      { ok: true, lastFailure: { errors: [fault.reason] } }
    );
    expect(observed.stop).toHaveBeenCalledTimes(1);
  } finally {
    await removeTempTree(home);
  }
});

test('watch continues after a failed pass and exits 0 when stopped: the failure is in its record', async () => {
  scan.mockRejectedValueOnce(new Error('database unavailable'));
  scan.mockImplementationOnce(async () => {
    process.emit('SIGTERM');
    return [];
  });
  await withoutSleeps(async () => {
    expect(await workflowContinuationCommand(host, { json: true, watch: true })).toBe(0);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(output).toEqual([
      { ok: false, action: 'wake', error: 'database unavailable', startedRuns: [] },
      { ok: true, action: 'wake', accepted: 0, outcomes: [], startedRuns: [] },
    ]);
  });
});

/** Runs a watch whose engine changes in its first pass; returns its exit and what text it printed. */
async function watchedEngineChange(json: boolean, current: string | undefined) {
  fingerprint = 'a';
  scan.mockImplementationOnce(async () => {
    fingerprint = current;
    return [];
  });
  // Ends the loop if the check misses the change, so the failure is an assertion, not a hang.
  scan.mockImplementationOnce(async () => {
    process.emit('SIGTERM');
    return [];
  });
  const printed: string[] = [];
  const spies = (['log', 'error'] as const).map(stream =>
    spyOn(console, stream).mockImplementation((line: string) => {
      printed.push(`${stream}: ${line}`);
    })
  );
  try {
    await withoutSleeps(async () => {
      expect(await workflowContinuationCommand(host, { json, watch: true })).toBe(75);
    });
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  // No pass starts on the old engine once the change is there.
  expect(scan).toHaveBeenCalledTimes(1);
  return printed.at(-1);
}

const ENGINE_CHANGED = {
  ok: true,
  action: 'wake',
  restart: 'engine_changed',
  loaded: 'a',
  current: 'b',
};

test('a watch no job follows exits 75 when the engine changed, saying why and what to run', async () => {
  const text = await watchedEngineChange(false, 'b');
  expect(text).toStartWith('error: wake: this watch starts no more work');
  expect(text).toContain('(a -> b)');
  expect(text).toContain('archon workflow wake --watch again');
  expect(text).toContain('archon workflow wake schedule install');

  scan.mockReset();
  scan.mockResolvedValue([]);
  await watchedEngineChange(true, 'b');
  expect(output.at(-1)).toEqual({
    ...ENGINE_CHANGED,
    message: text?.replace('error: wake: ', ''),
  });

  // An upgrade that deletes the binary leaves no engine to name.
  scan.mockReset();
  scan.mockResolvedValue([]);
  expect(await watchedEngineChange(false, undefined)).toContain('(a is gone)');
});

test('the watch the installed job started exits 75 when the engine changed, for the job to restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'archon-wake-job-'));
  try {
    const definition = join(directory, 'job.plist');
    await writeFile(definition, 'job');
    startedByJob(definition);
    await watchedEngineChange(true, 'b');
    expect(output.at(-1)).toEqual(ENGINE_CHANGED);

    scan.mockReset();
    scan.mockResolvedValue([]);
    startedByJob(definition);
    expect(await watchedEngineChange(false, 'b')).toBe(
      'log: wake: engine changed (a -> b), exiting to restart'
    );
  } finally {
    await removeTempTree(directory);
  }
});

test('SIGTERM wakes installed idle sleep without firing its timer or scanning again', async () => {
  const installed = Promise.withResolvers<void>();
  const originalTimeout = globalThis.setTimeout;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let fireIdleTimer: (() => void) | undefined;
  const timers: {
    setTimeout(callback: () => void, delay?: number): ReturnType<typeof setTimeout>;
  } = globalThis;
  // Only the wake loop's idle sleep; the retention loop's sleep runs as is, and the stop
  // clears its timer.
  const timer = spyOn(timers, 'setTimeout').mockImplementation((callback, delay) => {
    if (delay !== 5_000) return originalTimeout(callback, delay);
    fireIdleTimer = callback;
    idleTimer = originalTimeout(callback, 5_000);
    installed.resolve();
    return idleTimer;
  });
  let done = false;
  const command = workflowContinuationCommand(host, { json: true, watch: true }).then(result => {
    done = true;
    return result;
  });
  try {
    await installed.promise;
    process.emit('SIGTERM');
    // Well before the idle timer: only the pass's record is still being written.
    await until(() => done);
    expect(done).toBe(true);
    expect(await command).toBe(0);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(timer.mock.calls.filter(([, delay]) => delay === 5_000)).toHaveLength(1);
  } finally {
    timer.mockRestore();
    if (idleTimer) clearTimeout(idleTimer);
    process.emit('SIGTERM');
    fireIdleTimer?.();
    await command;
  }
});

test.each([false, true])(
  'watch reports settled outcome before draining cleanup on shutdown (failed=%p)',
  async failed => {
    const started = Promise.withResolvers<void>();
    const drained = Promise.withResolvers<void>();
    let done = false;
    resume.mockImplementationOnce(async (_host, _runId, _context, _cursor, _actor, options) => {
      if (!options?.deferScratchCleanup) throw new Error('Cleanup must be deferred');
      options.deferScratchCleanup(async () => {
        process.emit('SIGTERM');
        started.resolve();
        await drained.promise;
      });
      return {
        kind: 'accepted',
        run: makeTestWorkflowRun(),
        workflow,
        settled: Promise.resolve(
          failed
            ? { success: false, error: 'DAG failed', workflowRunId: 'run' }
            : { success: true, workflowRunId: 'run' }
        ),
      };
    });
    scan.mockImplementationOnce(async (_store, _now, admit) => [
      {
        runId: 'run',
        ...wakeAdmission(
          await admit(makeTestWorkflowRun(), {
            kind: 'wait',
            pauseId: 'wait',
            nodeId: 'hold',
            resumeAt: '2026-08-24T11:00:00Z',
          })
        ),
      },
    ]);
    const command = workflowContinuationCommand(host, { json: true, watch: true }).then(result => {
      done = true;
      return result;
    });
    try {
      await started.promise;
      expect(output[0]).toMatchObject({
        ok: !failed,
        accepted: 1,
        outcomes: [{ status: failed ? 'failed' : 'completed' }],
      });
      expect(done).toBe(false);
    } finally {
      drained.resolve();
    }
    expect(await command).toBe(0);
    expect(scan).toHaveBeenCalledTimes(1);
  }
);

test('a failed accepted report still drains cleanup and fails the wake', async () => {
  const cleanup = mock(async () => {});
  resume.mockImplementationOnce(async (_host, _runId, _context, _cursor, _actor, options) => {
    options?.deferScratchCleanup?.(cleanup);
    return {
      kind: 'accepted',
      run: makeTestWorkflowRun(),
      workflow,
      settled: Promise.resolve({ success: true, workflowRunId: 'run' }),
    };
  });
  scan.mockImplementationOnce(async (_store, _now, admit) => [
    {
      runId: 'run',
      ...wakeAdmission(
        await admit(makeTestWorkflowRun(), {
          kind: 'wait',
          pauseId: 'wait',
          nodeId: 'hold',
          resumeAt: '2026-08-24T11:00:00Z',
        })
      ),
    },
  ]);
  writeStdout.mockImplementationOnce(async () => {
    throw new Error('stdout closed');
  });
  expect(await workflowContinuationCommand(host, { json: true })).toBe(1);
  expect(cleanup).toHaveBeenCalledTimes(1);
  expect(output).toEqual([{ ok: false, action: 'wake', error: 'stdout closed', startedRuns: [] }]);
});

function observing(
  sourceInstanceId: string,
  unservedBindings: ObservingSource['unservedBindings'] = []
): ObservingSource {
  return {
    sourceInstanceId,
    everySeconds: 60,
    version: 'v1',
    plugin: { receive: async () => ({ status: 'rejected', reason: 'unauthenticated' }) },
    bindings: [],
    descriptions: [],
    refused: [],
    labels: [],
    openedIssues: [],
    unservedBindings,
  };
}

function observation(receipts: string[]) {
  const dispatch = mock(async () => null);
  const unserved = [
    {
      wait: { workflowName: 'host', event: 'review', about: 'abc', itemKey: 'issue-3' },
      reason: "item 'issue-3' names no pull request under the binding's item mapping",
    },
  ];
  const unservedBindings = [{ bindingId: 'pr-labels', reason: 'a label wake is not observed' }];
  const pass = mock(async () => [
    {
      source: 'github',
      cause: 'interval' as const,
      waits: 2,
      labels: 1,
      openedIssues: 0,
      reads: 1,
      receipts,
      replayed: [] as string[],
      conflicts: 0,
      unserved,
      unservedBindings,
      bindings: [],
    },
  ]);
  const rung = mock(async () => false);
  const sources = [observing('github', unservedBindings)];
  const set: { -readonly [Key in keyof EventSetSnapshot]: EventSetSnapshot[Key] } = {
    sources,
    files: [],
    faults: [],
  };
  const stop = mock(async () => undefined);
  const readPullRequests = mock(async () => ({ merged: false, errors: [] }));
  const nothing = { started: [], failures: [], news: [] };
  const tick = mock<WakeObservation['rules']['tick']>(async () => nothing);
  const look = mock<WakeObservation['rules']['attention']['look']>(async () => nothing);
  // No look is due until the wake stops, as with no attention rule.
  const due = mock<WakeObservation['rules']['attention']['due']>(
    until =>
      new Promise(resolve => {
        if (until.aborted) resolve();
        else until.addEventListener('abort', () => resolve(), { once: true });
      })
  );
  const endAttention = mock(async () => undefined);
  const attention = { follow: () => undefined, due, look, stop: endAttention };
  return {
    dispatch,
    pass,
    rung,
    unserved,
    unservedBindings,
    set,
    observing: sources,
    stop,
    tick,
    attention,
    value: {
      observer: { observing: sources, pass, rung },
      events: { current: set },
      notices: [],
      stop,
      dispatch,
      readPullRequests,
      rules: { tick, attention },
    },
  };
}

test('watch says what it observes, and starts what an observed wait admitted on its host', async () => {
  const observed = observation(['woken', 'unmatched']);
  admitOn('build-host', 'request-1');
  scan.mockImplementationOnce(async () => {
    process.emit('SIGTERM');
    return [];
  });
  expect(
    await workflowContinuationCommand(host, { json: true, watch: true }, async () => observed.value)
  ).toBe(0);
  expect(output[0]).toEqual({
    ok: true,
    action: 'wake',
    observe: [{ source: 'github', everySeconds: 60 }],
  });
  // The observation loop runs beside the continuation pass, so its line has no fixed place.
  expect(output.find(line => (line as { action?: string }).action === 'observe')).toEqual({
    ok: true,
    action: 'observe',
    source: 'github',
    cause: 'interval' as const,
    waits: 2,
    labels: 1,
    openedIssues: 0,
    reads: 1,
    started: 1,
    conflicts: 0,
    unserved: observed.unserved,
    unservedBindings: observed.unservedBindings,
  });
  expect(observedDrains()).toEqual(['build-host']);
  expect(observed.dispatch).toHaveBeenCalledWith('request-1', 'build-host');
  expect(drainLines()).toEqual([
    {
      ok: true,
      action: 'observe',
      drain: 'build-host',
      startedRuns: [{ runId: 'request-1', hostId: 'build-host' }],
      refusedStarts: [],
      retryingStarts: [],
    },
  ]);
});

test('a wake starts the clock times that came on their hosts, and fails on one it cannot start', async () => {
  const observed = observation([]);
  const start = {
    bindingId: 'report',
    scheduledFor: '2026-12-29T08:00:00+01:00',
    startId: 'due-start',
    receiptId: 'due',
    hostId: 'build-host',
  };
  const failure = { file: '/t/broken.json', error: 'did not start: unknown user' };
  observed.tick.mockImplementation(async () => ({
    started: [start],
    failures: [failure],
    news: [failure],
  }));
  expect(await workflowContinuationCommand(host, { json: true }, async () => observed.value)).toBe(
    1
  );
  expect(output).toContainEqual({ ok: true, action: 'observe', clock: [start] });
  expect(output).toContainEqual({ ok: false, action: 'observe', ...failure });
  expect(observedDrains()).toEqual(['build-host']);
});

const attentionStart = {
  bindingId: 'look-after-it',
  changes: 2,
  startId: 'told',
  receiptId: 'told-receipt',
  hostId: 'build-host',
};

test('a one-shot wake looks at the attention rules once, after it read them, and drains what they start', async () => {
  const observed = observation([]);
  const calls: string[] = [];
  observed.tick.mockImplementation(async () => {
    calls.push('read');
    return { started: [], failures: [], news: [] };
  });
  observed.attention.look.mockImplementation(async () => {
    calls.push('look');
    return { started: [attentionStart], failures: [], news: [] };
  });
  expect(await workflowContinuationCommand(host, { json: true }, async () => observed.value)).toBe(
    0
  );
  expect(calls).toEqual(['read', 'look']);
  expect(output).toContainEqual({ ok: true, action: 'observe', attention: [attentionStart] });
  expect(observedDrains()).toEqual(['build-host']);
  expect(observed.attention.stop).toHaveBeenCalledTimes(1);
});

test('a watch looks when a look is due, between its passes, and ends the subscription as it stops', async () => {
  const observed = observation([]);
  observed.attention.due.mockImplementationOnce(async () => undefined);
  observed.attention.look.mockImplementation(async () => {
    process.emit('SIGTERM');
    return { started: [attentionStart], failures: [], news: [] };
  });
  expect(
    await workflowContinuationCommand(host, { json: true, watch: true }, async () => observed.value)
  ).toBe(0);
  expect(observed.attention.look).toHaveBeenCalledTimes(1);
  expect(observedDrains()).toEqual(['build-host']);
  expect(observed.attention.stop).toHaveBeenCalledTimes(1);
});

test('a one-shot wake names the run its observation started as text, and exits 0', async () => {
  admitOn('build-host', 'request-1');
  const observed = observation(['woken']);
  const { status, stdout } = await captureCommand({}, () =>
    workflowContinuationCommand(host, {}, async () => observed.value)
  );
  expect(status).toBe(0);
  expect(stdout).toContain('observe: started run request-1 on host build-host\n');
  expect(stdout).not.toContain('wake: started run');
});

test('a wake reports an observed start whose binding does not read, and still drains the others', async () => {
  const observed = observation(['woken', 'damaged']);
  expect(await workflowContinuationCommand(host, { json: true }, async () => observed.value)).toBe(
    1
  );
  expect(output.find(line => (line as { action?: string }).action === 'observe')).toMatchObject({
    ok: false,
    started: 1,
    error: 'binding b does not read',
  });
  expect(observedDrains()).toEqual(['build-host']);
});

test('a host whose drain failed is drained again on the next pass, with no new observation', async () => {
  const observed = observation(['woken']);
  // The wait closed when its receipt was recorded, so the next pass observes nothing; the
  // third observation pass stops the watch.
  observed.pass
    .mockImplementationOnce(async () => [
      {
        source: 'github',
        cause: 'interval' as const,
        waits: 1,
        labels: 0,
        openedIssues: 0,
        reads: 1,
        receipts: ['woken'],
        replayed: [],
        conflicts: 0,
        unserved: [],
        unservedBindings: [],
        bindings: [],
      },
    ])
    .mockImplementationOnce(async () => [])
    .mockImplementation(async () => {
      process.emit('SIGTERM');
      return [];
    });
  drain.mockResolvedValue(undefined);
  drain.mockRejectedValueOnce(new Error('database unavailable'));
  await withoutSleeps(async () => {
    expect(
      await workflowContinuationCommand(
        host,
        { json: true, watch: true },
        async () => observed.value
      )
    ).toBe(0);
    expect(output).toContainEqual({
      ok: false,
      action: 'observe',
      drain: 'build-host',
      startedRuns: [],
      refusedStarts: [],
      retryingStarts: [],
      error: "host 'build-host' drain failed: database unavailable",
      hint: 'The next wake pass on this install drains it again; archon trigger drain --host build-host does it now.',
    });
    expect(observedDrains()).toEqual(['build-host', 'build-host']);
  });
});

test.each([
  ['a new watch', true],
  ['a one-shot wake', undefined],
] as const)(
  'a host whose drain failed before the watch ended is drained by %s',
  async (_label, watch) => {
    const home = await mkdtemp(join(tmpdir(), 'archon-wake-owed-'));
    const savedHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = home;
    try {
      // Only the source's binding names the host: no trigger file does.
      await writeEventFiles([
        {
          sourceInstanceId: 'github',
          module: 'archon:github',
          config: {},
          observe: { everySeconds: 60 },
          bindings: [{ binding: { bindingId: 'build', hostId: 'build-host' } }],
        },
      ]);
      // Every drain of the host fails until this watch has stopped.
      const observed = observation(['woken']);
      drain.mockImplementation(async ({ hostId }) => {
        if (hostId !== 'build-host') return;
        process.emit('SIGTERM');
        throw new Error('database unavailable');
      });
      await workflowContinuationCommand(
        host,
        { json: true, watch: true },
        async () => observed.value
      );
      expect(observedDrains()).toContain('build-host');

      // The wait is closed, so the next process observes nothing about the start.
      drain.mockClear();
      drain.mockImplementation(async ({ hostId }) => {
        if (watch && hostId === 'build-host') process.emit('SIGTERM');
      });
      const quiet = observation([]);
      quiet.pass.mockImplementation(async () => []);
      if (watch)
        // A watch that never drains the host ends after its second pass, and fails below.
        scan.mockResolvedValueOnce([]).mockImplementation(async () => {
          process.emit('SIGTERM');
          return [];
        });
      const code = await withoutSleeps(() =>
        workflowContinuationCommand(host, { json: true, watch }, async () => quiet.value)
      );
      expect(code).toBe(0);
      expect(observedDrains()).toEqual(['build-host']);
    } finally {
      if (savedHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = savedHome;
      await removeTempTree(home);
    }
  }
);

/** Drains of the observed host refuse its start on the first pass, and also fail with `fault`. */
function refuseObservedStart(fault?: Error): void {
  let refused = false;
  drain.mockImplementation(async drained => {
    if (drained.hostId === INSTALL_HOST || refused) return;
    refused = true;
    drained.startRefused?.(
      refusedStartFields({
        startId: null,
        receiptId: 'woken',
        bindingId: 'build',
        hostId: 'build-host',
        workflow: 'missing',
        itemKey: null,
        refusal: { reason: 'launch_preparation_failed', problem: 'the workflow is gone' },
        causedBy: null,
        restartOf: null,
        timer: false,
        standsAlone: false,
        withdrawable: false,
        retryable: true,
      })
    );
    throw new ResourceStartDrainError([
      { receiptId: 'woken', error: new Error('the workflow is gone'), refused: true },
      ...(fault ? [{ error: fault }] : []),
    ]);
  });
}

/** A watch whose first pass observes a start on `build-host`; its third pass stops it. */
async function watchObservedStart(): Promise<void> {
  const observed = observation(['woken']);
  const [report] = await observed.pass();
  if (!report) throw new Error('Expected an observed report');
  observed.pass
    .mockImplementationOnce(async () => [report])
    .mockImplementationOnce(async () => [])
    .mockImplementation(async () => {
      process.emit('SIGTERM');
      return [];
    });
  await withoutSleeps(() =>
    workflowContinuationCommand(host, { json: true, watch: true }, async () => observed.value)
  );
}

const RETRY_WOKEN = 'archon start retry --start woken --binding build';
const drainLines = () => output.filter(line => 'drain' in (line as object));

test('a start an observed host refused is reported with its retry, and its host is not drained again', async () => {
  refuseObservedStart();
  await watchObservedStart();
  expect(drainLines()).toEqual([
    {
      ok: false,
      action: 'observe',
      drain: 'build-host',
      startedRuns: [],
      retryingStarts: [],
      refusedStarts: [
        expect.objectContaining({
          receiptId: 'woken',
          bindingId: 'build',
          lines: expect.arrayContaining([expect.stringContaining(RETRY_WOKEN)]),
        }),
      ],
    },
  ]);
  expect(JSON.stringify(drainLines())).not.toContain('trigger drain');
  expect(observedDrains()).toEqual(['build-host']);
});

test('an observed drain that refused a start and failed reports both and is drained again', async () => {
  refuseObservedStart(new Error('database unavailable'));
  await watchObservedStart();
  expect(drainLines()).toEqual([
    expect.objectContaining({
      retryingStarts: [],
      refusedStarts: [expect.objectContaining({ receiptId: 'woken' })],
      error: "host 'build-host' drain failed: database unavailable",
      hint: expect.stringContaining('archon trigger drain --host build-host'),
    }),
  ]);
  expect(observedDrains()).toEqual(['build-host', 'build-host']);
});

test('a one-shot wake that only refused an observed start exits 1 and prints its retry as text', async () => {
  refuseObservedStart();
  const observed = observation(['woken']);
  const { status, stderr } = await captureCommand({}, () =>
    workflowContinuationCommand(host, {}, async () => observed.value)
  );
  expect(status).toBe(1);
  expect(stderr).toContain(RETRY_WOKEN);
  expect(stderr).not.toContain('trigger drain');
});

test('a host whose start is still queued is drained again while its label is observed', async () => {
  const observed = observation([]);
  const report = {
    source: 'github',
    cause: 'interval' as const,
    waits: 0,
    labels: 1,
    openedIssues: 0,
    reads: 1,
    conflicts: 0,
  };
  const quiet = { unserved: [], unservedBindings: [], bindings: [] };
  // The label start is recorded, then the same label is observed again: a replay. Each
  // drain returns with the start still queued at capacity.
  observed.pass
    .mockImplementationOnce(async () => [
      { ...report, ...quiet, receipts: ['woken'], replayed: [] },
    ])
    .mockImplementationOnce(async () => [
      { ...report, ...quiet, receipts: [], replayed: ['woken'] },
    ])
    .mockImplementation(async () => {
      process.emit('SIGTERM');
      return [];
    });
  drain.mockResolvedValue(undefined);
  await withoutSleeps(async () => {
    expect(
      await workflowContinuationCommand(
        host,
        { json: true, watch: true },
        async () => observed.value
      )
    ).toBe(0);
    expect(observedDrains()).toEqual(['build-host', 'build-host']);
    // The replay starts nothing new, so it is not counted as a start.
    expect(
      output
        .filter(line => (line as { action?: string }).action === 'observe')
        .map(line => (line as { started?: number }).started)
    ).toEqual([1, 0]);
  });
});

test('watch keeps observing at its interval while a resumed run is still running', async () => {
  let finish!: (value: { success: true; workflowRunId: string }) => void;
  const settled = new Promise<{ success: true; workflowRunId: string }>(resolve => {
    finish = resolve;
  });
  scan.mockImplementationOnce(async () => [
    { runId: 'long', kind: 'accepted', run: makeTestWorkflowRun(), workflow, settled },
  ]);
  const observed = observation([]);
  let passes = 0;
  // The resumed run ends only once three observation passes have run beside it.
  observed.pass.mockImplementation(async () => {
    passes += 1;
    if (passes === 3) {
      finish({ success: true, workflowRunId: 'long' });
      process.emit('SIGTERM');
    }
    return [];
  });
  await withoutSleeps(async () => {
    expect(
      await workflowContinuationCommand(
        host,
        { json: true, watch: true },
        async () => observed.value
      )
    ).toBe(0);
    expect(passes).toBe(3);
    expect(output).toContainEqual(
      expect.objectContaining({
        action: 'wake',
        outcomes: [expect.objectContaining({ runId: 'long', status: 'completed' })],
      })
    );
  });
});

test('a watch passes again while a run it resumed goes on, and reports each started run once', async () => {
  const long = Promise.withResolvers<{ success: true; workflowRunId: string }>();
  const started: { runId: string; hostId: string }[] = [];
  let done = false;
  const accepted = (runId: string, settled: typeof long.promise) => [
    { runId, kind: 'accepted' as const, run: makeTestWorkflowRun(), workflow, settled },
  ];
  scan
    .mockImplementationOnce(async () => {
      started.push({ runId: 'from-first-pass', hostId: 'host' });
      return accepted('long', long.promise);
    })
    .mockImplementationOnce(async () => {
      started.push({ runId: 'from-second-pass', hostId: 'host' });
      return accepted('waiting', Promise.resolve({ success: true, workflowRunId: 'waiting' }));
    })
    .mockImplementationOnce(async () => {
      // The second pass is reported although the first one's run still goes on.
      expect(output).toMatchObject([{ outcomes: [{ runId: 'waiting', status: 'completed' }] }]);
      process.emit('SIGTERM');
      return [];
    });
  await withoutSleeps(async () => {
    const command = workflowContinuationCommand(
      host,
      { json: true, watch: true },
      undefined,
      undefined,
      started
    ).then(code => {
      done = true;
      return code;
    });
    await until(() => output.length === 2);
    // Stopped, but the run it resumed has not ended.
    expect(done).toBe(false);
    started.push({ runId: 'from-run-end', hostId: 'host' });
    long.resolve({ success: true, workflowRunId: 'long' });
    expect(await command).toBe(0);
  });
  expect(scan).toHaveBeenCalledTimes(3);
  const results = output as { outcomes: { runId: string }[]; startedRuns: { runId: string }[] }[];
  expect(results.map(result => result.outcomes.map(({ runId }) => runId))).toEqual([
    ['waiting'],
    [],
    ['long'],
  ]);
  expect(results.map(result => result.startedRuns.map(({ runId }) => runId))).toEqual([
    ['from-first-pass', 'from-second-pass'],
    [],
    ['from-run-end'],
  ]);
});

test('a watch whose result cannot be written waits for its resumed runs, then fails', async () => {
  const long = Promise.withResolvers<{ success: true; workflowRunId: string }>();
  scan.mockImplementationOnce(async () => [
    {
      runId: 'long',
      kind: 'accepted',
      run: makeTestWorkflowRun(),
      workflow,
      settled: long.promise,
    },
  ]);
  // The empty second pass fails to write its result, and the failure that says so.
  const closed = async (): Promise<void> => {
    throw new Error('stdout closed');
  };
  writeStdout.mockImplementationOnce(closed).mockImplementationOnce(async () => {
    setImmediate(() => long.resolve({ success: true, workflowRunId: 'long' }));
    return closed();
  });
  await withoutSleeps(async () => {
    expect(await workflowContinuationCommand(host, { json: true, watch: true })).toBe(1);
  });
  expect(output).toMatchObject([
    { action: 'wake', outcomes: [{ runId: 'long', status: 'completed' }] },
    { ok: false, action: 'wake', error: 'stdout closed' },
  ]);
});

test('a watch observes at once when a delivery rang, without waiting for its next pass', async () => {
  const observed = observation([]);
  observed.rung.mockImplementationOnce(async () => false).mockImplementation(async () => true);
  let passes = 0;
  observed.pass.mockImplementation(async () => {
    passes += 1;
    if (passes === 2) process.emit('SIGTERM');
    return [];
  });
  await withoutSleeps(async () => {
    await workflowContinuationCommand(
      host,
      { json: true, watch: true },
      async () => observed.value
    );
  });
  // Asked after one second and after two; the interval between passes is five.
  expect(observed.rung).toHaveBeenCalledTimes(2);
  expect(passes).toBe(2);
});

test('an engine update stops observation too, while a resumed run is still running', async () => {
  const originalTimeout = globalThis.setTimeout;
  const timers: {
    setTimeout(callback: () => void, delay?: number): ReturnType<typeof setTimeout>;
  } = globalThis;
  const timer = spyOn(timers, 'setTimeout').mockImplementation((callback: () => void) =>
    originalTimeout(callback, 0)
  );
  let finish!: (value: { success: true; workflowRunId: string }) => void;
  const settled = new Promise<{ success: true; workflowRunId: string }>(resolve => {
    finish = resolve;
  });
  scan.mockImplementationOnce(async () => [
    { runId: 'long', kind: 'accepted', run: makeTestWorkflowRun(), workflow, settled },
  ]);
  const observed = observation([]);
  let passes = 0;
  // Archon is updated during the second pass; the resumed run ends a little later.
  observed.pass.mockImplementation(async () => {
    passes += 1;
    if (passes === 2) {
      fingerprint = 'updated';
      originalTimeout(() => finish({ success: true, workflowRunId: 'long' }), 30);
    }
    return [];
  });
  try {
    expect(
      await workflowContinuationCommand(
        host,
        { json: true, watch: true },
        async () => observed.value
      )
    ).toBe(75);
    // No observation pass started on the old engine after the update was seen.
    expect(passes).toBe(2);
    expect(
      output.filter(line => (line as { restart?: string }).restart === 'engine_changed')
    ).toHaveLength(1);
  } finally {
    timer.mockRestore();
  }
});

test('a pass drains the install hosts without waiting for a resumed run to finish', async () => {
  // A trigger file names a host, so the pass drains it. The drain's first store read is the
  // install hold; returning one ends the drain there.
  const { mkdir, rm, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const triggers = join(String(process.env.ARCHON_HOME), 'triggers');
  await mkdir(triggers, { recursive: true });
  await writeFile(
    join(triggers, 'stage.json'),
    JSON.stringify({
      version: 1,
      sourceInstanceId: 'stage',
      binding: {
        bindingId: 'stage',
        bindingRevision: null,
        hostId: 'factory',
        runAsUserId: 'operator',
        resource: 'build',
        overlap: 'queue',
        launch: {
          cwd: '/project',
          workflowName: 'build',
          inputs: {},
          isolation: { kind: 'in-place' },
        },
      },
    })
  );
  const drained = mock(async () => ({
    holds: [
      {
        id: 'install',
        target: { scope: 'install' as const },
        setBy: 'operator',
        setAt: '2026-11-22T00:00:00.000Z',
        reason: null,
      },
    ],
    allows: [],
  }));
  drain.mockImplementation(realDrain);
  const drainingHost = {
    ...host,
    // The held pass records that the host's drain did not fail.
    deps: {
      store: { getWorkflowRun: getRun, listHolds: drained, recordHostDrain: async () => undefined },
    },
  } as unknown as typeof host;
  let finish: (result: { success: true; workflowRunId: string }) => void = () => undefined;
  resume.mockImplementationOnce(async () => ({
    kind: 'accepted',
    run: makeTestWorkflowRun(),
    workflow,
    settled: new Promise(resolve => {
      finish = resolve;
    }),
  }));
  scan.mockImplementationOnce(async (_store, _now, admit) => [
    {
      runId: 'run',
      ...wakeAdmission(
        await admit(makeTestWorkflowRun(), {
          kind: 'wait',
          pauseId: 'wait',
          nodeId: 'hold',
          resumeAt: '2026-08-24T11:00:00Z',
        })
      ),
    },
  ]);
  try {
    const pass = workflowContinuationCommand(drainingHost, { json: true });
    for (let tries = 0; drained.mock.calls.length === 0 && tries < 100; tries++)
      await Bun.sleep(10);
    // The resumed run has not settled, and the queued work was already tried.
    expect(drained).toHaveBeenCalled();
    finish({ success: true, workflowRunId: 'run' });
    expect(await pass).toBe(0);
  } finally {
    await rm(triggers, { recursive: true, force: true });
  }
});

/** Makes `process.env` exactly `next`, as a new process would start with it. */
function replaceEnv(next: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) if (!(key in next)) delete process.env[key];
  Object.assign(process.env, next);
}

test('after the install env file rotates, the next run the wake job resumes gets the new credential, as a CLI start does', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'archon-wake-env-change-')));
  const saved = { ...process.env };
  // The installed job runs its watch in the install home, so the repo-scope env file it loads
  // is the home's own, never one beside the test runner.
  const savedCwd = process.cwd();
  process.chdir(home);
  /** Every diagnostic line: the logger's, stderr's and the console's. */
  const diagnostics: string[] = [];
  const previousSink = setLogSink(line => void diagnostics.push(line));
  const stderr = spyOn(process.stderr, 'write').mockImplementation(chunk => {
    diagnostics.push(String(chunk));
    return true;
  });
  const consoles = (['log', 'warn', 'error'] as const).map(level =>
    spyOn(console, level).mockImplementation((...args: unknown[]) => {
      diagnostics.push(args.map(String).join(' '));
    })
  );
  try {
    await mkdir(join(home, 'schedules'));
    const definition = join(home, 'schedules', 'job.xml');
    const env = join(home, '.env');
    await writeFile(definition, 'job');
    await writeFile(env, 'CLAUDE_CODE_OAUTH_TOKEN=old-token-value\n');
    await utimes(definition, new Date(0), new Date(0));
    await utimes(env, new Date(0), new Date(0));
    startedByJob(definition);
    // What the job hands every watcher it starts: the environment it was installed with,
    // which still carries a stale token.
    const inherited = {
      ...saved,
      ARCHON_HOME: home,
      CLAUDE_CODE_OAUTH_TOKEN: 'stale-inherited-value',
      [SCHEDULE_KEY_ENV]: JOB_KEY,
    };
    // A resumed run executes in the watcher's process, and its provider reads this env.
    const received: (string | undefined)[] = [];
    resume.mockImplementation(async () => {
      received.push(process.env.CLAUDE_CODE_OAUTH_TOKEN);
      return NOT_ACCEPTED;
    });
    // Every pass resumes a due run. The first pass then rotates the account; any later pass
    // ends its watch, so a watch that misses the rotation resumes again on the old token.
    let passes = 0;
    scan.mockImplementation(async (_store, _now, admit) => {
      passes++;
      const due = [
        {
          runId: 'run',
          ...wakeAdmission(
            await admit(makeTestWorkflowRun(), {
              kind: 'wait',
              pauseId: 'wait',
              nodeId: 'hold',
              resumeAt: '2026-08-24T11:00:00Z',
            })
          ),
        },
      ];
      if (passes === 1) await writeFile(env, 'CLAUDE_CODE_OAUTH_TOKEN=new-token-value\n');
      else process.emit('SIGTERM');
      return due;
    });
    // A watcher as the job starts it: a new process on the inherited env, booted as cli.ts
    // boots every command.
    const watcher = (): Promise<number> =>
      withoutSleeps(async () => {
        replaceEnv(inherited);
        await loadCliEnv(home);
        return workflowContinuationCommand(host, {
          json: true,
          watch: true,
        });
      });

    expect(await watcher()).toBe(0);
    // The rotation stops the watch before another pass resumes on the env it booted with.
    expect(scan).toHaveBeenCalledTimes(1);
    expect(output.at(-1)).toEqual({
      ok: true,
      action: 'wake',
      stop: 'env_changed',
      path: env,
    });
    // The job starts the next watcher, whose resume gets the rotated token.
    expect(await watcher()).toBe(0);
    expect(received).toEqual(['old-token-value', 'new-token-value']);
    // A CLI start from the same inherited env and install file resolves the same token.
    const cli: NodeJS.ProcessEnv = { ...inherited };
    await loadCliEnv(home, { env: cli });
    expect(cli.CLAUDE_CODE_OAUTH_TOKEN).toBe('new-token-value');

    const written = JSON.stringify(output) + diagnostics.join('\n');
    for (const value of ['old-token-value', 'new-token-value', 'stale-inherited-value'])
      expect(written).not.toContain(value);
  } finally {
    process.chdir(savedCwd);
    replaceEnv(saved);
    setLogSink(previousSink);
    stderr.mockRestore();
    for (const spy of consoles) spy.mockRestore();
    await removeTempTree(home);
  }
});

test('a repo-scope env file created after the watch started is a change', async () => {
  const root = await mkdtemp(join(tmpdir(), 'archon-wake-repo-env-'));
  try {
    // The watch's cwd had no `.archon/.env` when it started.
    const repoEnv = join(root, '.archon', '.env');
    const env = [{ stop: 'env_changed' as const, path: repoEnv, identity: undefined }];
    expect(inputChange(env)).toBeUndefined();
    await mkdir(join(root, '.archon'));
    await writeFile(repoEnv, 'CLAUDE_CODE_OAUTH_TOKEN=x\n');
    expect(inputChange(env)).toMatchObject({ path: repoEnv });
  } finally {
    await removeTempTree(root);
  }
});

test("the job's watch stops when a plugin it loaded is updated, and the next one keeps running", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'archon-wake-plugins-')));
  try {
    const definition = join(home, 'job.xml');
    await writeFile(definition, 'job');
    const plugin = join(home, 'plugins', 'installed', 'acme', 'repo', 'provider-claude');
    await mkdir(plugin, { recursive: true });
    await writeFile(join(plugin, 'receipt.json'), '{"version":"0.20.1"}');
    // `archon update` has replaced the binary and started this watch; its plugins step ends
    // during the first pass.
    let passes = 0;
    scan.mockImplementation(async () => {
      passes++;
      if (passes === 1) await writeFile(join(plugin, 'receipt.json'), '{"version":"0.20.2-new"}');
      if (passes === 3) process.emit('SIGTERM');
      return [];
    });
    const watch = (): Promise<number> =>
      withHome(home, undefined, () =>
        withoutSleeps(async () => {
          startedByJob(definition);
          return workflowContinuationCommand(host, { json: true, watch: true });
        })
      );
    expect(await watch()).toBe(0);
    expect(passes).toBe(1);
    expect(output.at(-1)).toEqual({
      ok: true,
      action: 'wake',
      stop: 'plugins_changed',
      path: join(home, 'plugins', 'installed'),
    });
    // The watch the job starts next loads the new version, so it has nothing to stop for.
    expect(await watch()).toBe(0);
    expect(passes).toBe(3);
  } finally {
    await removeTempTree(home);
  }
});

test('a watch no job started warns once when an env file it loaded changes, and keeps running', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'archon-wake-env-by-hand-')));
  const saved = { ...process.env };
  const savedCwd = process.cwd();
  process.chdir(home);
  const printed: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    printed.push(args.map(String).join(' '));
  });
  try {
    const env = join(home, '.env');
    await writeFile(env, 'CLAUDE_CODE_OAUTH_TOKEN=old-token-value\n');
    await utimes(env, new Date(0), new Date(0));
    // The first pass rotates the token, the second sees the warning's baseline, the third ends.
    let passes = 0;
    scan.mockImplementation(async () => {
      passes++;
      if (passes === 1) await writeFile(env, 'CLAUDE_CODE_OAUTH_TOKEN=new-token-value\n');
      if (passes === 3) process.emit('SIGTERM');
      return [];
    });
    const watch = (json: boolean): Promise<number> =>
      withoutSleeps(async () => {
        replaceEnv({ ...saved, ARCHON_HOME: home, [SCHEDULE_KEY_ENV]: '' });
        await loadCliEnv(home);
        return workflowContinuationCommand(host, { json, watch: true });
      });

    expect(await watch(true)).toBe(0);
    // Nothing restarts a watch started by hand, so it does not stop.
    expect(scan).toHaveBeenCalledTimes(3);
    // Both loops check before each pass, and one change warns once.
    expect(output.filter(line => (line as { warning?: string }).warning !== undefined)).toEqual([
      { ok: true, action: 'wake', warning: 'env_changed', path: env },
    ]);
    expect(output.some(line => (line as { stop?: string }).stop !== undefined)).toBe(false);
    expect(JSON.stringify(output)).not.toContain('token-value');

    passes = 0;
    scan.mockClear();
    expect(await watch(false)).toBe(0);
    expect(scan).toHaveBeenCalledTimes(3);
    const lines = printed.filter(line => line.includes(`env changed (${env})`));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('token-value');
  } finally {
    process.chdir(savedCwd);
    replaceEnv(saved);
    log.mockRestore();
    await removeTempTree(home);
  }
});

test('a resumed run executing when the env file changes runs to its end before the watch exits', async () => {
  const home = await mkdtemp(join(tmpdir(), 'archon-wake-env-mid-run-'));
  try {
    await mkdir(join(home, 'schedules'));
    const definition = join(home, 'schedules', 'job.xml');
    const env = join(home, '.env');
    await writeFile(definition, 'job');
    await writeFile(env, 'CLAUDE_CODE_OAUTH_TOKEN=old-token-value\n');
    await utimes(definition, new Date(0), new Date(0));
    await utimes(env, new Date(0), new Date(0));
    startedByJob(definition);
    let finish!: (value: { success: true; workflowRunId: string }) => void;
    const settled = new Promise<{ success: true; workflowRunId: string }>(resolve => {
      finish = resolve;
    });
    scan.mockImplementationOnce(async () => [
      { runId: 'long', kind: 'accepted', run: makeTestWorkflowRun(), workflow, settled },
    ]);
    const observed = observation([]);
    let passes = 0;
    let stopSeenWhileRunning = false;
    // The operator rotates the token while the resumed run executes; the observation loop
    // sees it on its next check and stops the watch, and the run ends a little later.
    observed.pass.mockImplementation(async () => {
      passes += 1;
      if (passes === 1) await writeFile(env, 'CLAUDE_CODE_OAUTH_TOKEN=new-token-value\n');
      return [];
    });
    // The run ends some ticks after the watch has stopped, so a watch that exits on its stop
    // without waiting for the run would return first.
    let runEnded = false;
    let ticksAfterStop = 0;
    const finishAfterStop = setInterval(() => {
      if (!output.some(line => (line as { stop?: string }).stop === 'env_changed')) return;
      stopSeenWhileRunning = true;
      if (++ticksAfterStop < 20) return;
      clearInterval(finishAfterStop);
      runEnded = true;
      finish({ success: true, workflowRunId: 'long' });
    }, 1);
    await withHome(home, undefined, () =>
      withoutSleeps(async () => {
        const code = await workflowContinuationCommand(
          host,
          { json: true, watch: true },
          async () => observed.value
        );
        expect(runEnded).toBe(true);
        expect(code).toBe(0);
      })
    );
    clearInterval(finishAfterStop);
    // The watch stopped while the run was still executing, and did not exit until it ended:
    // the run is reported completed, not left to a dead owner.
    expect(stopSeenWhileRunning).toBe(true);
    expect(passes).toBe(1);
    expect(scan).toHaveBeenCalledTimes(1);
    const stopAt = output.findIndex(line => (line as { stop?: string }).stop === 'env_changed');
    const doneAt = output.findIndex(
      line => (line as { action?: string }).action === 'wake' && 'outcomes' in (line as object)
    );
    expect(stopAt).toBeGreaterThanOrEqual(0);
    expect(doneAt).toBeGreaterThan(stopAt);
    expect(output[doneAt]).toMatchObject({
      outcomes: [expect.objectContaining({ runId: 'long', status: 'completed' })],
    });
  } finally {
    await removeTempTree(home);
  }
});

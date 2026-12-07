// @archon-test-isolated
// @archon-test-windows
/**
 * `archon trigger check` reads the bindings this install can start, wherever a timer's
 * config lives, and reports a start that would be refused for its inputs, reading only.
 * `trigger schedule` and the wake watcher name one job per home, whatever `ARCHON_HOME`'s spelling.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { providerRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { loadConfig } from '@archon/core/config/config-loader';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { createWorkflowOperations } from '@archon/core/operations/workflow-operations';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { InProcessWorkflowEngine } from '@archon/workflows/in-process-engine';
import {
  createInMemoryWorkflowHostStore,
  createScratchWorkflowStore,
} from '../test-support/workflow-store';
import {
  installNativeSchedule,
  removeNativeSchedule,
  type NativeScheduleOptions,
} from '../triggers/native-schedule';
import { triggerCommand } from './trigger';
import { wakeLastPassPath, writeWakeLastPass } from '@archon/core/workflows/wake-last-pass';
import * as sourceConfigFile from '@archon/core/workflows/source-config-file';
import { workflowWakeScheduleConfig, workflowWakeScheduleTarget } from './wake-schedule';

const tempRoots = trackTempRoots();

/** The commands a refusal tells the operator to run, as printed between backticks. */
function commandsIn(message: string): string[] {
  return [...message.matchAll(/\(`([^`]+)`\)/g)].map(match => match[1] ?? '');
}

/**
 * The arguments `archon` receives when the operator runs `command` in their shell: PowerShell
 * on Windows, `sh` elsewhere. The shell is the subject here, so it runs for real.
 */
function argumentsOf(command: string): string[] {
  const rest = command.replace(/^archon /, '');
  const argv =
    process.platform === 'win32'
      ? [
          'powershell.exe',
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand',
          Buffer.from(
            `function archon { foreach ($a in $args) { [Console]::Out.WriteLine($a) } }; archon ${rest}`,
            'utf16le'
          ).toString('base64'),
        ]
      : ['sh', '-c', `printf '%s\\n' ${rest}`];
  const result = Bun.spawnSync(argv);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().split(/\r?\n/).slice(0, -1);
}
const previousHome = process.env.ARCHON_HOME;
const previousSources = process.env.ARCHON_WEBHOOK_SOURCES;

afterEach(() => {
  if (previousHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = previousHome;
  if (previousSources === undefined) delete process.env.ARCHON_WEBHOOK_SOURCES;
  else process.env.ARCHON_WEBHOOK_SOURCES = previousSources;
});

async function hostForTest(): Promise<WorkflowHost> {
  const records = createInMemoryWorkflowHostStore();
  const store = await createScratchWorkflowStore(tempRoots, records);
  const deps = {
    store,
    providers: providerRegistry,
    loadConfig,
    getAgentProvider: (): never => {
      throw new Error('No AI provider');
    },
  };
  const unsupported = async (): Promise<never> => {
    throw new Error('Unexpected host effect');
  };
  return {
    deps,
    records,
    engine: new InProcessWorkflowEngine(deps),
    operations: createWorkflowOperations({
      store: { ...store, deleteWorkflowRun: unsupported },
      hostStore: records,
      getUserRole: async id => (await records.users.getUserById(id))?.role,
      requestDetachedRunStop: unsupported,
      isRunOwnedByThisProcess: () => false,
      probeRunOwner: async () => 'absent',
      reclaimRunWorktree: unsupported,
      reclaimContainerEnv: unsupported,
    }),
  };
}

// `a` is required, `b` is not declared.
const WORKFLOW =
  'name: stage\ndescription: A stage\ninputs:\n  a: { required: true }\nnodes:\n  - id: one\n    bash: echo one\n';

interface CheckedBinding {
  file: string;
  workflowName: string | null;
  timer: string | null;
  problems: string[];
}

async function fixture() {
  const root = tempRoots(await realpath(await mkdtemp(join(tmpdir(), 'archon-trigger-check-'))));
  const project = join(root, 'project');
  const archonHome = join(root, 'home');
  await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
  await writeFile(join(project, '.archon', 'workflows', 'stage.yaml'), WORKFLOW);
  await mkdir(join(archonHome, 'triggers'), { recursive: true });
  process.env.ARCHON_HOME = archonHome;
  registerBuiltinProviders();
  setPlatformPolicies([]);
  const scheduled: string[][] = [];
  const runCommand: NativeScheduleOptions['runCommand'] = async (executable, args) => {
    scheduled.push([executable, ...args]);
  };
  // A job is validated by its scheduler's path rules, so the scheduler must be one whose
  // rules accept the host paths this fixture writes: Task Scheduler on Windows, launchd elsewhere.
  const { schedules, timerPrefix, removeByHand } =
    process.platform === 'win32'
      ? {
          schedules: { platform: 'win32', windowsUserId: 'me', runCommand } as const,
          timerPrefix: join(archonHome, 'schedules', 'com.archon.trigger.'),
          removeByHand: 'schtasks.exe /Delete /TN \\Archon\\com.archon.trigger.',
        }
      : {
          schedules: {
            platform: 'darwin',
            uid: 501,
            launchAgentsDirectory: join(root, 'LaunchAgents'),
            runCommand,
          } as const,
          timerPrefix: join(root, 'LaunchAgents', 'com.archon.trigger.'),
          removeByHand: 'launchctl bootout gui/501/com.archon.trigger.',
        };
  const config = (inputs: Record<string, unknown>, schedule = true) => ({
    version: 1,
    sourceInstanceId: 'timer',
    binding: {
      bindingId: 'timer',
      bindingRevision: null,
      hostId: 'host',
      runAsUserId: 'user',
      resource: 'stage',
      overlap: 'queue',
      launch: { cwd: project, workflowName: 'stage', inputs, isolation: { kind: 'in-place' } },
    },
    ...(schedule ? { schedule: { intervalSeconds: 1800, runAtLoad: false } } : {}),
  });
  /** A timer whose config file is outside the triggers directory, as `schedule install` leaves it. */
  const installTimer = async (path: string, flag = '--binding'): Promise<void> => {
    await installNativeSchedule(
      {
        id: 'timer',
        programArguments: ['/opt/archon/bin/archon', 'trigger', 'fire', flag, path],
        workingDirectory: project,
        archonHome,
        path: '/usr/bin:/bin',
        schedule: { intervalSeconds: 1800, runAtLoad: false },
        output: 'log',
        removeCommand: `archon trigger schedule remove ${flag} ${path}`,
        installCommand: `archon trigger schedule install ${flag} ${path}`,
      },
      schedules
    );
  };
  const check = async (): Promise<{
    bindings: CheckedBinding[];
    observing?: Record<string, unknown>;
    error: unknown;
  }> => {
    let printed = '';
    const stdout = spyOn(process.stdout, 'write').mockImplementation(((
      chunk: unknown,
      encodingOrCallback?: unknown,
      callback?: () => void
    ) => {
      // The check prints one pretty JSON document; log lines are single-line.
      if (String(chunk).startsWith('{\n')) printed = String(chunk);
      (typeof encodingOrCallback === 'function'
        ? (encodingOrCallback as () => void)
        : callback)?.();
      return true;
    }) as typeof process.stdout.write);
    let error: unknown;
    try {
      await triggerCommand(await hostForTest(), 'check', [], {}, { schedules });
    } catch (caught) {
      error = caught;
    } finally {
      stdout.mockRestore();
    }
    if (printed === '') throw error;
    return {
      ...(JSON.parse(printed) as {
        bindings: CheckedBinding[];
        observing?: Record<string, unknown>;
      }),
      error,
    };
  };
  return {
    root,
    archonHome,
    config,
    installTimer,
    check,
    scheduled,
    schedules,
    timerPrefix,
    removeByHand,
  };
}

// `schedule install` writes the job with `--config`, the spelling a timer installed before the
// run-config flags existed still carries, and `fire` also names the file `--binding`. A
// discovery that knows only one of them silently stops reporting a working timer.
test.each(['--config', '--binding'])(
  'reports an installed timer outside the triggers directory that passes an undeclared input (%s)',
  async flag => {
    const { root, archonHome, config, installTimer, check, scheduled, timerPrefix } =
      await fixture();
    const path = join(root, 'bindings', 'merge-queue.json');
    await mkdir(join(root, 'bindings'));
    await writeFile(path, JSON.stringify(config({ a: 1, b: 1 })));
    await installTimer(path, flag);
    scheduled.length = 0;
    // The home holds no config.yaml yet; check must not create one.
    const listing = async () => [
      await readdir(join(archonHome, 'triggers')),
      await readdir(archonHome),
      await readdir(root),
    ];
    const before = await listing();

    const { bindings, error } = await check();

    expect(bindings).toEqual([
      expect.objectContaining({
        file: path,
        workflowName: 'stage',
        timer: expect.stringContaining(timerPrefix),
        problems: [
          expect.stringContaining("Cannot run workflow 'stage': it does not declare input 'b'"),
        ],
      }),
    ]);
    expect(error).toBeInstanceOf(Error);
    // Reading only: no scheduler command, no file written.
    expect(scheduled).toEqual([]);
    expect(await listing()).toEqual(before);
  }
);

test('reports a timer that omits a required input, naming it', async () => {
  const { root, config, installTimer, check } = await fixture();
  const path = join(root, 'timer.json');
  await writeFile(path, JSON.stringify(config({})));
  await installTimer(path);

  expect((await check()).bindings[0]?.problems).toEqual(["Workflow 'stage' requires input 'a'."]);
});

test('finds a timer when ARCHON_HOME reaches its home through a symlink', async () => {
  const { root, archonHome, config, installTimer, check } = await fixture();
  const path = join(root, 'timer.json');
  await writeFile(path, JSON.stringify(config({})));
  await installTimer(path);
  const alias = join(root, 'home-link');
  await symlink(archonHome, alias);
  process.env.ARCHON_HOME = alias;

  expect((await check()).bindings).toEqual([
    expect.objectContaining({ file: path, problems: ["Workflow 'stage' requires input 'a'."] }),
  ]);
});

test('reports a timer whose config file is gone, with how to remove it by hand', async () => {
  const { root, config, installTimer, check, removeByHand } = await fixture();
  const path = join(root, 'timer.json');
  await writeFile(path, JSON.stringify(config({ a: 1 })));
  await installTimer(path);
  await rm(path);

  const [broken] = (await check()).bindings;
  expect(broken).toMatchObject({ file: path, workflowName: null });
  expect(broken?.problems[0]).toContain('is missing; every tick fails');
  expect(broken?.problems[0]).toContain(removeByHand);
});

test('reports an invalid timer config inside the triggers directory with how to remove the timer', async () => {
  const { archonHome, config, installTimer, check, removeByHand } = await fixture();
  const path = join(archonHome, 'triggers', 'timer.json');
  await writeFile(path, JSON.stringify(config({ a: 1 })));
  await installTimer(path);
  await writeFile(path, JSON.stringify({ ...config({ a: 1 }), schedule: {} }));

  const [broken] = (await check()).bindings;
  expect(broken).toMatchObject({ file: path, timer: expect.any(String) });
  expect(broken?.problems[0]).toContain('is invalid: Invalid trigger configuration fields');
  expect(broken?.problems[0]).toContain(removeByHand);
});

test('a fire-only file may leave a required input to --inputs, but not pass an undeclared one', async () => {
  const { archonHome, config, check } = await fixture();
  const path = join(archonHome, 'triggers', 'fire-only.json');
  await writeFile(path, JSON.stringify(config({}, false)));
  const clean = await check();
  expect(clean.bindings).toEqual([expect.objectContaining({ file: path, problems: [] })]);
  expect(clean.error).toBeUndefined();

  await writeFile(path, JSON.stringify(config({ b: 1 }, false)));
  expect((await check()).bindings[0]?.problems).toEqual([
    expect.stringContaining("does not declare input 'b'"),
  ]);
});

test('reports the outcomes after which a stage a fire-only file starts would stop its item', async () => {
  const { root, archonHome, config, check } = await fixture();
  // The fixture's stage, with an outcome nothing binds and no asks, waits or final.
  await writeFile(
    join(root, 'project', '.archon', 'workflows', 'stage.yaml'),
    'name: stage\ndescription: A stage\ninputs:\n  a: { required: true }\nreturns: { node: one, outcome: stage }\nnodes:\n  - id: one\n    bash: echo \'{"stage":"replan"}\'\n    output_format:\n      type: object\n      properties:\n        stage: { type: string, enum: [replan] }\n      required: [stage]\n'
  );
  await writeFile(
    join(archonHome, 'triggers', 'fire-only.json'),
    JSON.stringify(config({}, false))
  );

  const checked = (await check()) as unknown as { stops: { workflow: string; outcome: string }[] };

  expect(checked.stops).toEqual([
    expect.objectContaining({ workflow: 'stage', outcome: 'replan' }),
  ]);
});

test('names the observing sources nothing watches with the fix, and the watcher once installed', async () => {
  const { root, check, schedules } = await fixture();
  const plugin = join(root, 'source.mjs');
  await writeFile(
    plugin,
    `export default () => ({
  receive: async () => ({ kind: 'ignored' }),
  observedLabels: { reads: [{ bindingId: 'order', repo: { host: 'github.com', path: 'acme/app' }, label: 'factory', labellers: ['Wirasm'] }] },
  observedOpenedIssues: {
    reads: [{ bindingId: 'triage', repo: { host: 'github.com', path: 'acme/app' } }],
    unserved: [{ bindingId: 'closing', reason: 'only an opened issue is observed' }],
  },
  unservedBindings: [{ bindingId: 'comments', reason: 'a comment.changed event is not observed' }],
  observe: async () => ({ events: [] }),
});
`
  );
  const sources = join(root, 'sources.json');
  await writeFile(
    sources,
    JSON.stringify({
      version: 1,
      sources: [
        { sourceInstanceId: 'github', module: plugin, config: {}, observe: { everySeconds: 60 } },
      ],
    })
  );
  delete process.env.ARCHON_WEBHOOK_SOURCES;
  expect((await check()).observing).toBeUndefined();
  process.env.ARCHON_WEBHOOK_SOURCES = sources;
  const observed = [
    {
      source: 'github',
      everySeconds: 60,
      // Who can start the binding by adding the label, as its selector admits.
      labels: [
        {
          bindingId: 'order',
          repo: { host: 'github.com', path: 'acme/app' },
          label: 'factory',
          labellers: ['Wirasm'],
        },
      ],
      openedIssues: [{ bindingId: 'triage', repo: { host: 'github.com', path: 'acme/app' } }],
      unservedBindings: [
        { bindingId: 'closing', reason: 'only an opened issue is observed' },
        { bindingId: 'comments', reason: 'a comment.changed event is not observed' },
      ],
    },
  ];

  const unwatched = await check();
  expect(unwatched.observing).toEqual({
    sources: observed,
    watcher: { installed: false, registered: false },
    unwatched: true,
    fix: expect.stringContaining('Run archon workflow wake schedule install.'),
  });
  // A report, not a binding problem: the check still passes.
  expect(unwatched.error).toBeUndefined();

  await installNativeSchedule(workflowWakeScheduleConfig(), schedules);
  const watched = await check();
  expect(watched.observing).toEqual({
    sources: observed,
    watcher: { installed: true, registered: true },
    unwatched: false,
  });
  expect(watched.error).toBeUndefined();

  // The job discards the watcher's output; a failed last pass is reported, still not an error.
  const lastPass = wakeLastPassPath();
  await mkdir(dirname(lastPass), { recursive: true });
  const failed = {
    at: '2026-11-23T21:30:00.000Z',
    pid: 1,
    ok: false,
    parts: {
      observe: {
        at: '2026-11-23T21:30:00.000Z',
        ok: false,
        errors: ["Webhook source 'github' resolved an unknown run-as user"],
      },
    },
  };
  await writeWakeLastPass(lastPass, failed);
  const failing = await check();
  expect(failing.observing).toEqual({
    sources: observed,
    watcher: { installed: true, registered: true, lastPass: failed },
    unwatched: false,
    problem:
      "The wake watcher runs, but its last pass, at 2026-11-23T21:30:00.000Z, failed: Webhook source 'github' resolved an unknown run-as user.",
  });
  expect(failing.error).toBeUndefined();

  // The watcher passes now, but one before it exited with a failure: check names that exit.
  const lastExit = {
    at: '2026-11-23T21:29:00.000Z',
    pid: 42,
    code: 1,
    reason: 'uncaught exception: store closed',
  };
  await writeWakeLastPass(lastPass, { ...failed, ok: true, parts: {}, lastExit });
  expect((await check()).observing?.problem).toBe(
    'The wake watcher runs, but its last pass, at 2026-11-23T21:30:00.000Z, succeeded. A watcher (pid 42) exited with code 1 at 2026-11-23T21:29:00.000Z: uncaught exception: store closed.'
  );

  // A record that exists but fails validation is a problem, not "no pass recorded".
  await writeFile(lastPass, JSON.stringify({ ...failed, ok: 'yes' }));
  const unreadable = await check();
  expect(unreadable.observing).toEqual({
    sources: observed,
    watcher: { installed: true, registered: true },
    unwatched: false,
    problem: expect.stringContaining(`its last-pass record ${lastPass} could not be read`),
  });
  expect(unreadable.error).toBeUndefined();

  // With the sources file only in the job (passed with --sources), check reads the file the
  // job's watcher recorded.
  delete process.env.ARCHON_WEBHOOK_SOURCES;
  await writeWakeLastPass(lastPass, { ...failed, ok: true, parts: {}, sources });
  expect((await check()).observing).toMatchObject({ sources: observed, unwatched: false });
});

test('sees the wake watcher, and removes it, under another spelling of the home', async () => {
  const { root, archonHome, check, schedules } = await fixture();
  const plugin = join(root, 'source.mjs');
  await writeFile(
    plugin,
    'export default () => ({ receive: async () => ({ kind: "ignored" }), observe: async () => ({ events: [] }) });\n'
  );
  const sources = join(root, 'sources.json');
  await writeFile(
    sources,
    JSON.stringify({
      version: 1,
      sources: [
        { sourceInstanceId: 'github', module: plugin, config: {}, observe: { everySeconds: 60 } },
      ],
    })
  );
  process.env.ARCHON_WEBHOOK_SOURCES = sources;
  const alias = join(root, 'home-link');
  await symlink(archonHome, alias, 'junction');
  process.env.ARCHON_HOME = alias;
  const { path } = await installNativeSchedule(workflowWakeScheduleConfig(120), schedules);
  const jobs = async (): Promise<string[]> => readdir(dirname(path));
  // The installed job's watcher records its pass, naming the sources file only it was given.
  const lastPass = wakeLastPassPath(workflowWakeScheduleTarget());
  await mkdir(dirname(lastPass), { recursive: true });
  await writeWakeLastPass(lastPass, {
    at: '2026-11-23T21:30:00.000Z',
    pid: 1,
    ok: true,
    parts: {},
    sources,
  });

  process.env.ARCHON_HOME = `${archonHome}${sep}`;
  // The job records ARCHON_HOME as spelled: another spelling is refused, never a second job.
  const installed = await jobs();
  const refusal = await installNativeSchedule(workflowWakeScheduleConfig(120), schedules).then(
    () => '',
    (error: unknown) => (error as Error).message
  );
  expect(refusal).toContain(`It was installed with ARCHON_HOME ${alias};`);
  expect(commandsIn(refusal)).toEqual([
    'archon workflow wake schedule remove',
    'archon workflow wake schedule install --interval 120',
  ]);
  expect(await jobs()).toEqual(installed);
  delete process.env.ARCHON_WEBHOOK_SOURCES;
  expect((await check()).observing).toMatchObject({ unwatched: false });
  process.env.ARCHON_HOME = archonHome;
  expect(await removeNativeSchedule(workflowWakeScheduleTarget(), schedules)).toBe(true);
  expect(await Bun.file(path).exists()).toBe(false);
});

test('warns of a settled-check wake on a source that does not observe, and only there, from one read of the sources file', async () => {
  const { root, check } = await fixture();
  const sources = join(root, 'sources.json');
  const observing = join(root, 'observing.mjs');
  await writeFile(
    observing,
    'export default () => ({ receive: async () => ({}), observe: async () => ({}) });\n'
  );
  const wake = (bindingId: string, kind: string) => ({
    bindingId,
    selector: { kind, actions: [kind === 'checks.settled' ? 'settled' : 'changed'] },
    wake: { workflow: 'host', wait: 'checks', about: { field: `${kind.split('.')[0]}.revision` } },
  });
  await writeFile(
    sources,
    JSON.stringify({
      version: 1,
      sources: [
        {
          sourceInstanceId: 'github',
          module: join(root, 'not-loaded.mjs'),
          config: { bindings: [wake('settled', 'checks.settled'), wake('each', 'check.changed')] },
        },
        {
          sourceInstanceId: 'polling',
          module: observing,
          observe: { everySeconds: 60 },
          config: { bindings: [wake('observed', 'checks.settled')] },
        },
      ],
    })
  );
  // The watcher's last pass names another file; ARCHON_WEBHOOK_SOURCES comes first.
  const recorded = join(root, 'recorded-sources.json');
  await writeFile(
    recorded,
    JSON.stringify({
      version: 1,
      sources: [
        {
          sourceInstanceId: 'recorded',
          module: join(root, 'not-loaded.mjs'),
          config: { bindings: [wake('settled', 'checks.settled')] },
        },
      ],
    })
  );
  const lastPass = wakeLastPassPath();
  await mkdir(dirname(lastPass), { recursive: true });
  await writeWakeLastPass(lastPass, {
    at: '2026-11-23T21:30:00.000Z',
    pid: 1,
    ok: true,
    parts: {},
    sources: recorded,
  });
  process.env.ARCHON_WEBHOOK_SOURCES = sources;
  // Both reports come from one read, so an edit to the file during a check cannot split them.
  const reads = spyOn(sourceConfigFile, 'readSourceConfig');
  try {
    const checked = (await check()) as unknown as {
      unobservedWakes?: unknown;
      observing?: { sources: { source: string }[] };
      error: unknown;
    };
    // Only the settled wake on the source that does not observe; a report, so the check
    // still passes.
    expect(checked.unobservedWakes).toEqual([
      { source: 'github', bindingId: 'settled', reason: expect.stringContaining('observe') },
    ]);
    expect(checked.observing?.sources.map(source => source.source)).toEqual(['polling']);
    expect(checked.error).toBeUndefined();
    expect(reads.mock.calls).toEqual([[sources]]);
  } finally {
    reads.mockRestore();
    delete process.env.ARCHON_WEBHOOK_SOURCES;
  }
});

describe('schedule finds the binding timer however ARCHON_HOME is spelled', () => {
  async function scheduleFixture() {
    const base = await fixture();
    const host = await hostForTest();
    const user = await host.records.users.findOrCreateUserByPlatformIdentity('cli', 'me');
    if (!user) throw new Error('No run-as user');
    // A space, a `$` and a `'`: the printed commands must pass the path as one literal argument.
    const path = join(base.root, "my $team's bindings", 'timer.json');
    await mkdir(dirname(path));
    const timerConfig = base.config({ a: 1 });
    timerConfig.binding.runAsUserId = user.id;
    await writeFile(path, JSON.stringify(timerConfig));
    const alias = join(base.root, 'home-link');
    await symlink(base.archonHome, alias, 'junction');
    // Another job's definition that cannot be read, where enumerating installed jobs reads
    // (the plist, or on Windows the wrapper): no schedule operation may need it.
    const unrelated = `${base.timerPrefix}unrelated.${process.platform === 'win32' ? 'cmd' : 'plist'}`;
    await mkdir(unrelated, { recursive: true });
    const schedule = async (
      operation: string,
      options: { binding?: string; config?: string } = { binding: path }
    ): Promise<Record<string, unknown>> => {
      let printed = '';
      const stdout = spyOn(process.stdout, 'write').mockImplementation(((
        chunk: unknown,
        encodingOrCallback?: unknown,
        callback?: () => void
      ) => {
        printed += String(chunk);
        (typeof encodingOrCallback === 'function'
          ? (encodingOrCallback as () => void)
          : callback)?.();
        return true;
      }) as typeof process.stdout.write);
      try {
        await triggerCommand(host, 'schedule', [operation], options, {
          schedules: base.schedules,
        });
      } finally {
        stdout.mockRestore();
      }
      return JSON.parse(printed) as Record<string, unknown>;
    };
    const timerFiles = async (): Promise<string[]> =>
      (await readdir(dirname(base.timerPrefix))).filter(
        name => name.startsWith(basename(base.timerPrefix)) && name !== basename(unrelated)
      );
    return { ...base, path, alias, schedule, timerFiles };
  }

  test('status and remove find a timer installed under another spelling of the home', async () => {
    const { root, archonHome, alias, schedule, timerFiles } = await scheduleFixture();
    process.env.ARCHON_HOME = `${archonHome}${sep}`;
    await schedule('install');
    expect(await timerFiles()).not.toEqual([]);

    process.env.ARCHON_HOME = archonHome;
    expect(await schedule('status')).toMatchObject({ installed: true });
    process.env.ARCHON_HOME = join(root, 'other-home');
    expect(await schedule('status')).toMatchObject({ installed: false });
    process.env.ARCHON_HOME = alias;
    expect(await schedule('status')).toMatchObject({ installed: true });
    expect(await schedule('remove')).toMatchObject({ removed: true });
    expect(await timerFiles()).toEqual([]);
    expect(await schedule('status')).toMatchObject({ installed: false });
  });

  test('install under another spelling refuses rather than add a timer, and keeps the schedule', async () => {
    const { archonHome, alias, path, schedule, timerFiles, timerPrefix } = await scheduleFixture();
    process.env.ARCHON_HOME = `${archonHome}${sep}`;
    await schedule('install');
    await schedule('install');
    const installed = await timerFiles();
    const [definition] = installed.filter(name => /\.(plist|xml)$/.test(name));
    if (!definition) throw new Error('No timer installed');
    const bytes = await readFile(join(dirname(timerPrefix), definition));
    // The binding's schedule: every 1800 seconds, not at load.
    if (process.platform === 'win32') {
      const xml = bytes.subarray(2).toString('utf16le');
      expect(xml).toContain('<Interval>PT30M</Interval>');
      expect(xml).not.toContain('LogonTrigger');
    } else {
      const plist = bytes.toString('utf8');
      expect(plist).toContain('<key>StartInterval</key>\n    <integer>1800</integer>');
      expect(plist).toContain('<key>RunAtLoad</key>\n    <false/>');
    }

    // The job records ARCHON_HOME as spelled, so another spelling is refused, never added,
    // naming the spelling it was installed with and the commands that replace it.
    for (const spelling of [archonHome, alias]) {
      process.env.ARCHON_HOME = spelling;
      const refusal = await schedule('install').then(
        () => '',
        (error: unknown) => (error as Error).message
      );
      expect(refusal).toContain(
        `It was installed with ARCHON_HOME ${archonHome}${sep}; this install would record ${spelling}.`
      );
      expect(commandsIn(refusal).map(argumentsOf)).toEqual([
        ['trigger', 'schedule', 'remove', '--config', path],
        ['trigger', 'schedule', 'install', '--config', path],
      ]);
      expect(await timerFiles()).toEqual(installed);
    }
  });

  // A job an earlier release installed spells the binding file `--config`; `fire` also
  // accepts `--binding`, so schedule keeps the first spelling and writes new jobs with it too.
  test('a binding file named with --config is the timer schedule installs and reports', async () => {
    const { path, schedule, timerFiles, timerPrefix } = await scheduleFixture();
    expect(await schedule('install', { config: path })).toMatchObject({ bindingId: 'timer' });
    expect(await schedule('status', { config: path })).toMatchObject({ installed: true });
    // Where the arguments really are: launchd keeps them in the job's plist, and Task Scheduler
    // registers a launcher, keeping them in the wrapper `.cmd` file beside the task definition.
    // Reading every file the job wrote is what a reader of either looks at, and it fails if the
    // spelling lived only in the registration command, which no scheduler runs the flags from.
    const written = (
      await Promise.all(
        (await timerFiles()).map(name => Bun.file(join(dirname(timerPrefix), name)).text())
      )
    ).join('\n');
    expect(written).toContain('--config');
    expect(await schedule('remove', { config: path })).toMatchObject({ bindingId: 'timer' });
    expect(await timerFiles()).toEqual([]);
  });

  // A timer keeps its id only while the same three values feed it: the home's real path, the
  // binding's source instance and its id. A job installed by an earlier release is found by
  // this label, so a changed formula would leave it running beside the job this version writes.
  test('the timer of a binding keeps the id an earlier release installed it under', async () => {
    const { archonHome, schedule, timerFiles } = await scheduleFixture();
    await schedule('install');
    const expected = `com.archon.trigger.${createHash('sha256')
      .update(JSON.stringify([archonHome, 'timer', 'timer']))
      .digest('hex')}`;
    expect(await timerFiles()).toContainEqual(expect.stringContaining(expected));
    expect(await schedule('remove')).toMatchObject({ removed: true });
  });

  test('status reports a timer definition it cannot read instead of calling it absent', async () => {
    const { schedule, timerFiles, timerPrefix } = await scheduleFixture();
    await schedule('install');
    const [file] = await timerFiles();
    if (!file) throw new Error('No timer installed');
    const definition = join(dirname(timerPrefix), file);
    expect(await schedule('status')).toMatchObject({ installed: true });

    await rm(definition);
    await mkdir(definition);
    await expect(schedule('status')).rejects.toMatchObject({ code: 'EISDIR' });
    await expect(schedule('remove')).rejects.toMatchObject({ code: 'EISDIR' });
  });

  test("a timer an earlier version installed under a link spelling is not this version's", async () => {
    const { root, alias, path, schedules, schedule, timerFiles } = await scheduleFixture();
    // The earlier id hashed ARCHON_HOME as written: here, the link.
    const legacyId = createHash('sha256')
      .update(JSON.stringify([alias, 'timer', 'timer']))
      .digest('hex');
    await installNativeSchedule(
      {
        id: legacyId,
        programArguments: ['/opt/archon/bin/archon', 'trigger', 'fire', '--config', path],
        workingDirectory: join(root, 'project'),
        archonHome: alias,
        path: '/usr/bin:/bin',
        schedule: { intervalSeconds: 1800, runAtLoad: false },
        output: 'log',
        removeCommand: 'unused',
        installCommand: 'unused',
      },
      schedules
    );
    const legacy = await timerFiles();
    process.env.ARCHON_HOME = alias;
    expect(await schedule('status')).toMatchObject({ installed: false });
    expect(await schedule('remove')).toMatchObject({ removed: false });
    expect(await timerFiles()).toEqual(legacy);
  });

  test('remove with no timer installed says nothing was removed', async () => {
    const { schedule } = await scheduleFixture();
    expect(await schedule('remove')).toMatchObject({ removed: false });
  });
});

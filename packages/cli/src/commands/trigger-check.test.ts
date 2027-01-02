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
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { createScratchWorkflowHost } from '../test-support/workflow-store';
import { captureCli, captureStreams } from '../test-support/command';
import {
  installNativeSchedule,
  removeNativeSchedule,
  type NativeScheduleOptions,
} from '../triggers/native-schedule';
import { writeEventFiles } from '@archon/core/workflows/event-files.test-fixture';
import { createEventSet } from '@archon/core/workflows/event-set';
import { eventWatcherRecorder } from '@archon/core/workflows/event-watchers';
import type { EventsRead } from '@archon/core/workflows/events-read';
import { triggerCommand } from './trigger';
import { checkTriggers } from './trigger-check';
import type { CheckedFireBinding } from '../triggers/fire-binding-check';
import { wakeLastPassPath, writeWakeLastPass } from '@archon/core/workflows/wake-last-pass';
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

function hostForTest(): Promise<WorkflowHost> {
  return createScratchWorkflowHost(tempRoots);
}

// `a` is required, `b` is not declared.
const WORKFLOW =
  'name: stage\ndescription: A stage\ninputs:\n  a: { required: true }\nnodes:\n  - id: one\n    bash: echo one\n';

// Declares the outcome a run-ended binding starts `stage` on, and the asks an asks-settled one waits for.
const PLAN =
  'name: plan\ndescription: Plan\nreturns: { node: one, outcome: stage, asks: asks }\nnodes:\n  - id: one\n    bash: echo \'{"stage":"planned","asks":[]}\'\n    output_format:\n      type: object\n      properties:\n        stage: { type: string, enum: [planned] }\n      required: [stage]\n';

/** A `bindings` entry as `trigger check` prints it. */
type CheckedBinding = CheckedFireBinding;

async function fixture() {
  const root = tempRoots(await realpath(await mkdtemp(join(tmpdir(), 'archon-trigger-check-'))));
  const project = join(root, 'project');
  const archonHome = join(root, 'home');
  await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
  await writeFile(join(project, '.archon', 'workflows', 'stage.yaml'), WORKFLOW);
  await mkdir(join(archonHome, 'triggers'), { recursive: true });
  process.env.ARCHON_HOME = archonHome;
  delete process.env.ARCHON_WEBHOOK_SOURCES;
  registerBuiltinProviders();
  setPlatformPolicies([]);
  // One store for the whole fixture: its bindings run as a user it holds.
  const host = await hostForTest();
  const user = await host.records.users.findOrCreateUserByPlatformIdentity('cli', 'me');
  if (!user) throw new Error('Expected a user');
  const scheduled: string[][] = [];
  // While set, the scheduler answers that it has loaded no job (launchd print, schtasks /Query).
  const scheduler = { unloaded: false };
  const runCommand: NativeScheduleOptions['runCommand'] = async (executable, args) => {
    scheduled.push([executable, ...args]);
    if (scheduler.unloaded && (args[0] === 'print' || args[0] === '/Query'))
      throw new Error('not loaded');
    return '';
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
      runAsUserId: user.id,
      resource: 'stage',
      overlap: 'queue',
      launch: { cwd: project, workflowName: 'stage', inputs, isolation: { kind: 'in-place' } },
    },
    ...(schedule ? { schedule: { intervalSeconds: 1800, runAtLoad: false } } : {}),
  });
  /** A timer whose config file is outside the triggers directory, as `schedule install` leaves it. */
  const installTimer = async (path: string, flag = '--binding', id = 'timer'): Promise<void> => {
    await installNativeSchedule(
      {
        id,
        programArguments: ['/opt/archon/bin/archon', 'trigger', 'fire', flag, path],
        workingDirectory: project,
        archonHome,
        path: '/usr/bin:/bin',
        schedule: { intervalSeconds: 1800, runAtLoad: false },
        output: 'log',
        keyed: false,
        removeCommand: `archon trigger schedule remove ${flag} ${path}`,
        installCommand: `archon trigger schedule install ${flag} ${path}`,
      },
      schedules
    );
  };
  const check = async (
    options: { requireBindings?: boolean; operatorHost?: WorkflowHost } = {}
  ): Promise<{
    bindings: CheckedBinding[];
    events: EventsRead & { wakeJob?: Record<string, unknown> };
    exitCode: number;
    stderr: string;
  }> => {
    const { operatorHost, ...triggerOptions } = options;
    let exitCode = 0;
    // A failing check reports and returns 1; a throw means it could not report, so it propagates.
    const { stdout, stderr } = await captureStreams(async () => {
      exitCode =
        (await triggerCommand(operatorHost ?? host, 'check', [], triggerOptions, {
          schedules,
        })) ?? 0;
    });
    // The check prints one pretty JSON document; log lines are single-line.
    const start = stdout.lastIndexOf('\n{\n');
    return {
      ...(JSON.parse(stdout.slice(start + 1)) as {
        bindings: CheckedBinding[];
        events: EventsRead & { wakeJob?: Record<string, unknown> };
      }),
      exitCode,
      stderr,
    };
  };
  return {
    root,
    archonHome,
    host,
    user,
    config,
    installTimer,
    check,
    scheduled,
    scheduler,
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
    const listing = async () => [
      await readdir(join(archonHome, 'triggers')),
      await readdir(archonHome),
      await readdir(root),
    ];
    const before = await listing();

    const { bindings, exitCode } = await check();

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
    expect(exitCode).toBe(1);
    // Reading only: no scheduler command, no file written.
    expect(scheduled).toEqual([]);
    expect(await listing()).toEqual(before);
  }
);

describe('tells a missing triggers directory, an empty one and registered bindings apart', () => {
  const summary = (checked: object) => {
    const { directoryExists, counts } = checked as { directoryExists: boolean; counts: unknown };
    return { directoryExists, counts };
  };
  /** Every path under `root` with its size, to show the check wrote nothing. */
  const listing = async (root: string) =>
    Promise.all(
      (await readdir(root, { recursive: true })).sort().map(async name => {
        const path = join(root, name);
        return [name, (await Bun.file(path).exists()) ? Bun.file(path).size : 'dir'];
      })
    );

  test('a missing directory passes, says so, and stays missing; --require-bindings fails', async () => {
    const { root, archonHome, check } = await fixture();
    await rm(join(archonHome, 'triggers'), { recursive: true });
    const before = await listing(root);

    const checked = await check();

    expect(summary(checked)).toEqual({
      directoryExists: false,
      counts: { runEnded: 0, runFailed: 0, asksSettled: 0 },
    });
    // The field readers of today's output know still names the directory.
    expect((checked as unknown as { directory: string }).directory).toBe(
      join(archonHome, 'triggers')
    );
    expect(checked.stderr).toContain(`No trigger directory at ${join(archonHome, 'triggers')}`);
    expect(checked.exitCode).toBe(0);
    expect(await listing(root)).toEqual(before);
    // With the flag, the line is the failure and is written once.
    const required = await check({ requireBindings: true });
    expect(required.exitCode).toBe(1);
    expect(required.stderr.match(/No trigger directory at/g)).toHaveLength(1);
  });

  test('`--json --require-bindings` on the command line prints one report and exits 1', async () => {
    const { archonHome } = await fixture();
    const run = (args: string[]) =>
      captureCli(['trigger', 'check', ...args], {
        ARCHON_HOME: archonHome,
        ARCHON_WEBHOOK_SOURCES: '',
      });

    expect((await run(['--json'])).status).toBe(0);
    // Empty, then missing. The whole of stdout is the one report, so the check ran (a flag
    // the parser refused would also exit 1) and no error document follows it.
    for (const directoryExists of [true, false]) {
      if (!directoryExists) await rm(join(archonHome, 'triggers'), { recursive: true });
      const required = await run(['--json', '--require-bindings']);
      expect(required.status).toBe(1);
      expect(JSON.parse(required.stdout)).toMatchObject({ directoryExists });
    }
  });

  test('with --require-bindings, a broken fire-only file and no `on` binding fail with one line naming both', async () => {
    const { archonHome, config, check } = await fixture();
    // Undeclared input `b`: a problem on a fire-only file, which registers no `on` binding.
    await writeFile(
      join(archonHome, 'triggers', 'fire-only.json'),
      JSON.stringify(config({ b: 1 }, false))
    );

    const required = await check({ requireBindings: true });

    expect(required.exitCode).toBe(1);
    expect(required.stderr.trimEnd().split('\n')).toEqual([
      expect.stringMatching(/have problems.*\(0 of each\)/),
    ]);
  });

  test('a file that does not read is listed under unread with its fix and fails the check, after the whole report', async () => {
    const { archonHome, config, check } = await fixture();
    const broken = join(archonHome, 'triggers', 'broken.json');
    await writeFile(broken, '{ not json');
    await writeFile(
      join(archonHome, 'triggers', 'fire-only.json'),
      JSON.stringify(config({ a: 1 }, false))
    );

    const checked = await check();

    expect(checked.exitCode).toBe(1);
    expect((checked as unknown as { unread: unknown }).unread).toEqual([
      {
        file: broken,
        reason: expect.stringContaining(`${broken} is not readable JSON`),
        fix: `fix the JSON in ${broken} or delete it`,
      },
    ]);
    // The rest of the report is still there.
    expect(checked.bindings.map(binding => binding.file)).toEqual([
      join(archonHome, 'triggers', 'fire-only.json'),
    ]);
    expect(checked.stderr).toContain('1 trigger file(s) do not read');
  });

  test('a listed file that cannot be opened is listed under unread too, and the report still prints', async () => {
    const { archonHome, check } = await fixture();
    const unopenable = join(archonHome, 'triggers', 'broken.json');
    await mkdir(unopenable);

    const checked = await check();

    expect(checked.exitCode).toBe(1);
    expect((checked as unknown as { unread: unknown }).unread).toEqual([
      { file: unopenable, reason: expect.stringContaining(unopenable), fix: expect.any(String) },
    ]);
  });

  test('a top-level key this binary does not read is a warning naming file and key, never a failure', async () => {
    const { archonHome, config, check } = await fixture();
    const file = join(archonHome, 'triggers', 'fire-only.json');
    // A misspelled `schedule` leaves a fire-only binding; it must stay visible.
    await writeFile(file, JSON.stringify({ ...config({ a: 1 }, false), schedul: {} }));

    const checked = await check();

    expect(checked.exitCode).toBe(0);
    expect((checked as unknown as { unknownKeys: unknown }).unknownKeys).toEqual([
      { file, keys: ['schedul'] },
    ]);
    expect(checked.stderr).toContain(`warning: ${file} has top-level key 'schedul'`);
  });

  test('an empty directory passes with zero of each kind; --require-bindings fails', async () => {
    const { check } = await fixture();

    const checked = await check();

    expect(summary(checked)).toEqual({
      directoryExists: true,
      counts: { runEnded: 0, runFailed: 0, asksSettled: 0 },
    });
    expect(checked.stderr).toContain('(0 of each)');
    expect(checked.stderr).not.toContain('No trigger directory');
    expect(checked.exitCode).toBe(0);
    const required = await check({ requireBindings: true });
    expect(required.exitCode).toBe(1);
    expect(required.stderr.match(/\(0 of each\)/g)).toHaveLength(1);
  });

  test('registered bindings without problems pass, with or without --require-bindings', async () => {
    const { root, archonHome, config, check } = await fixture();
    const workflows = join(root, 'project', '.archon', 'workflows');
    await writeFile(join(workflows, 'plan.yaml'), PLAN);
    // Three stages, so each kind can be registered a different number of times without two
    // files binding the same trigger to the same stage.
    for (const stage of ['one', 'two', 'three'])
      await writeFile(
        join(workflows, `${stage}.yaml`),
        `name: ${stage}\ndescription: A stage\nnodes:\n  - id: one\n    bash: echo one\n`
      );
    const bind = (file: string, workflowName: string, on: Record<string, unknown>) => {
      const base = config({}, false);
      return writeFile(
        join(archonHome, 'triggers', `${file}.json`),
        JSON.stringify({
          ...base,
          sourceInstanceId: file,
          binding: { ...base.binding, launch: { ...base.binding.launch, workflowName } },
          on,
        })
      );
    };
    await bind('ended', 'one', { runEnded: { workflowName: 'plan', outcome: 'planned' } });
    for (const stage of ['one', 'two'])
      await bind(`failed-${stage}`, stage, { runFailed: { workflowName: 'plan' } });
    for (const stage of ['one', 'two', 'three'])
      await bind(`settled-${stage}`, stage, {
        asksSettled: { workflowName: 'plan', settled: 'answered' },
      });

    const checked = await check();

    expect(summary(checked)).toEqual({
      directoryExists: true,
      counts: { runEnded: 1, runFailed: 2, asksSettled: 3 },
    });
    const listed = checked as unknown as Record<
      'runEnded' | 'runFailed' | 'asksSettled',
      CheckedBinding[]
    >;
    expect(
      [...listed.runEnded, ...listed.runFailed, ...listed.asksSettled].flatMap(
        entry => entry.problems
      )
    ).toEqual([]);
    expect(checked.stderr).toBe('');
    expect(checked.exitCode).toBe(0);
    expect((await check({ requireBindings: true })).exitCode).toBe(0);
  });

  test("a project's missing default branch names the command that changes it", async () => {
    const { root, archonHome, host, config, check } = await fixture();
    const project = join(root, 'project');
    const remote = join(root, 'remote.git');
    const git = (...args: string[]): void => {
      const result = Bun.spawnSync(['git', ...args]);
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    };
    git('init', '-q', '--bare', '--initial-branch=dev', remote);
    await writeFile(join(project, '.archon', 'workflows', 'plan.yaml'), PLAN);
    await writeFile(
      join(project, '.archon', 'workflows', 'one.yaml'),
      'name: one\ndescription: A stage\nnodes:\n  - id: one\n    bash: echo one\n'
    );
    git('-C', project, 'init', '-q', '--initial-branch=dev');
    git('-C', project, 'add', '-A');
    git('-C', project, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');
    git('-C', project, 'remote', 'add', 'origin', remote);
    git('-C', project, 'push', '-q', 'origin', 'dev');

    const registered = await host.records.codebases.createCodebase({
      name: 'acme/widget',
      default_cwd: project,
      default_branch: 'missing',
    });
    const base = config({}, false);
    await writeFile(
      join(archonHome, 'triggers', 'ended.json'),
      JSON.stringify({
        ...base,
        sourceInstanceId: 'ended',
        binding: {
          ...base.binding,
          launch: {
            ...base.binding.launch,
            workflowName: 'one',
            isolation: { kind: 'default' },
          },
        },
        on: { runEnded: { workflowName: 'plan', outcome: 'planned' } },
      })
    );

    const checked = await check();

    expect(checked.exitCode).toBe(1);
    const evaluated = (checked as unknown as { runEnded: CheckedBinding[] }).runEnded;
    expect(evaluated[0]?.problems).toEqual([
      expect.stringContaining(
        `archon project set --project "${registered.id}" --base-branch <branch>`
      ),
    ]);
  });
});

describe('a base whose remote cannot be read', () => {
  const git = (...args: string[]): void => {
    const result = Bun.spawnSync(['git', ...args]);
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  };
  /** The fixture's project as a repository whose `origin` is a path that does not exist. */
  async function unreadable() {
    const base = await fixture();
    const project = join(base.root, 'project');
    git('init', '-q', '--initial-branch=dev', project);
    git('-C', project, 'add', '-A');
    git('-C', project, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');
    git('-C', project, 'remote', 'add', 'origin', join(base.root, 'gone.git'));
    const file = (id: string, form: object = {}, runAsUserId = base.user.id) => {
      const { schedule: _, ...config } = base.config({ a: 1 });
      return JSON.stringify({
        ...config,
        sourceInstanceId: id,
        binding: {
          ...config.binding,
          runAsUserId,
          bindingId: id,
          launch: { ...config.binding.launch, isolation: { kind: 'default' } },
        },
        ...form,
      });
    };
    const register = (id: string, form?: object, runAsUserId?: string) =>
      writeFile(join(base.archonHome, 'triggers', `${id}.json`), file(id, form, runAsUserId));
    /** `check` with per-user GitHub on and no user connected. */
    const checkPerUser = () =>
      base.check({
        operatorHost: {
          ...base.host,
          deps: {
            ...base.host.deps,
            isPerUserGitHubEnabled: () => true,
            getUserGithubToken: async () => undefined,
          },
        },
      });
    return { ...base, file, register, checkPerUser };
  }

  test('no fix removes a binding or its timer', async () => {
    const { root, file, register, installTimer, check } = await unreadable();
    // It starts the workflow that ends it: a second problem, which removal would fix.
    await register('ended', { on: { runEnded: { workflowName: 'stage', outcome: 'done' } } });
    await register('failed', { on: { runFailed: { workflowName: 'other' } } });
    await register('settled', { on: { asksSettled: { workflowName: 'stage', settled: 'any' } } });
    await register('fire-only');
    const timer = join(root, 'timer.json');
    await writeFile(
      timer,
      file('timer', { schedule: { intervalSeconds: 1800, runAtLoad: false } })
    );
    await installTimer(timer);

    const checked = await check();

    expect(checked.exitCode).toBe(1);
    const { runEnded, runFailed, asksSettled } = checked as unknown as Record<
      'runEnded' | 'runFailed' | 'asksSettled',
      CheckedBinding[]
    >;
    const entries = [...runEnded, ...runFailed, ...asksSettled, ...checked.bindings];
    expect(entries.map(entry => entry.bindingId).sort()).toEqual(
      ['ended', 'failed', 'fire-only', 'settled', 'timer'].sort()
    );
    expect(runEnded[0]?.problems).toHaveLength(2);
    for (const { problems, fix } of entries) {
      expect(problems[0]).toContain('base branch');
      expect(fix).toStartWith('restore access to the remote');
      expect(fix).not.toContain('remove');
    }
  }, 30_000);

  test('with per-user GitHub on, the report tells an unconnected run-as user to connect, and holds no token', async () => {
    const { register, checkPerUser } = await unreadable();
    await register('ended', { on: { runEnded: { workflowName: 'other', outcome: 'done' } } });
    const previousToken = process.env.GH_TOKEN;
    process.env.GH_TOKEN = 'ghu_hosttoken';
    try {
      const checked = await checkPerUser();

      const [entry] = (checked as unknown as { runEnded: CheckedBinding[] }).runEnded;
      for (const text of [entry?.problems[0], entry?.fix]) {
        expect(text).toContain('`archon auth github`');
        expect(text).toContain('Web UI Settings page');
      }
      expect(JSON.stringify(checked)).not.toContain('ghu_hosttoken');
      expect(checked.exitCode).toBe(1);
    } finally {
      if (previousToken === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = previousToken;
    }
  }, 30_000);

  test('with per-user GitHub on, no one is told to connect an unknown run-as user', async () => {
    const { register, checkPerUser } = await unreadable();
    const on = { runEnded: { workflowName: 'stage', outcome: 'done' } };
    await register('ended', { on }, 'alice');
    const clock = { at: '08:00', days: 'daily', timeZone: 'UTC' };
    await register('clock', { clock }, 'alice');

    const checked = await checkPerUser();

    const { runEnded } = checked as unknown as { runEnded: CheckedBinding[] };
    for (const entry of [runEnded[0], checked.bindings[0]]) {
      expect(entry?.problems[0]).toContain("unknown run-as user 'alice'");
      expect(entry?.fix).toContain('`archon trigger whoami`');
    }
    expect(JSON.stringify(checked)).not.toContain('archon auth github');
  }, 30_000);
});

describe('a run-as user this install does not know', () => {
  const FORMS: Record<string, object> = {
    ended: { on: { runEnded: { workflowName: 'plan', outcome: 'planned' } } },
    failed: { on: { runFailed: { workflowName: 'plan' } } },
    settled: { on: { asksSettled: { workflowName: 'plan', settled: 'answered' } } },
    'fire-only': {},
  };
  /** One file of each form and a timer's config outside the directory, all as `runAsUserId`. */
  async function everyForm(
    base: Awaited<ReturnType<typeof fixture>>,
    runAsUserId: string,
    pack?: object
  ) {
    const { schedule, ...rest } = base.config({ a: 1 });
    const text = (id: string, form: object) =>
      JSON.stringify({
        ...rest,
        sourceInstanceId: id,
        binding: { ...rest.binding, bindingId: id, runAsUserId },
        ...form,
        pack,
      });
    for (const [id, form] of Object.entries(FORMS))
      await writeFile(join(base.archonHome, 'triggers', `${id}.json`), text(id, form));
    await writeFile(join(base.root, 'timer.json'), text('timer', { schedule }));
  }
  /** Every binding the check lists, whatever its form, by id. */
  const entriesOf = (checked: object): CheckedBinding[] => {
    const { runEnded, runFailed, asksSettled, bindings } = checked as Record<
      'runEnded' | 'runFailed' | 'asksSettled' | 'bindings',
      CheckedBinding[]
    >;
    return [...runEnded, ...runFailed, ...asksSettled, ...bindings].sort((a, b) =>
      (a.bindingId ?? '').localeCompare(b.bindingId ?? '')
    );
  };

  test('is a problem of a binding of every form, with the fix its file needs, and is not created', async () => {
    const base = await fixture();
    await writeFile(join(base.root, 'project', '.archon', 'workflows', 'plan.yaml'), PLAN);
    await base.installTimer(join(base.root, 'timer.json'));
    const ids = ['ended', 'failed', 'fire-only', 'settled', 'timer'];

    await everyForm(base, base.user.id);
    const known = await base.check();
    expect(entriesOf(known).map(({ bindingId, problems }) => [bindingId, problems])).toEqual(
      ids.map(id => [id, []])
    );
    expect(known.exitCode).toBe(0);

    await everyForm(base, 'alice');
    const create = spyOn(base.host.records.users, 'findOrCreateUserByPlatformIdentity');
    const unknown = await base.check();
    expect(entriesOf(unknown).map(entry => entry.bindingId)).toEqual(ids);
    for (const { problems, file, timer, fix } of entriesOf(unknown)) {
      expect(problems).toEqual([expect.stringContaining("unknown run-as user 'alice'")]);
      expect(fix).toContain('`archon trigger whoami`');
      expect(fix).not.toContain('remove');
      // A registration is never edited in place; a timer's config elsewhere is.
      if (timer) expect(fix).toEndWith(`prints yours) in ${file}`);
      else
        expect(fix).toContain(`in a copy of ${file} that keeps its name, then archon trigger add`);
    }
    expect(unknown.exitCode).toBe(1);

    // An edit by hand would keep a pack's file from the pack's updates, so it is applied again.
    await everyForm(base, 'alice', {
      key: 'kit',
      repository: 'github.com/acme/widgets',
      binding: 'b',
    });
    const packed = entriesOf(await base.check());
    expect(packed.map(entry => entry.bindingId)).toEqual(ids);
    for (const { fix } of packed) {
      expect(fix).toStartWith(
        'archon pack bindings kit --repo github.com/acme/widgets --apply, with --run-as <user-id>'
      );
      expect(fix).not.toContain('remove');
    }
    expect(create).not.toHaveBeenCalled();
  });

  test('is reported beside a missing launch.cwd, for a file with `on` and one with `clock`', async () => {
    const { root, archonHome, config, check } = await fixture();
    const { binding, ...rest } = config({ a: 1 }, false);
    const clock = { at: '08:00', days: 'daily', timeZone: 'UTC' };
    for (const [id, form] of Object.entries({ ended: FORMS.ended, clock: { clock } }))
      await writeFile(
        join(archonHome, 'triggers', `${id}.json`),
        JSON.stringify({
          ...rest,
          sourceInstanceId: id,
          binding: {
            ...binding,
            bindingId: id,
            runAsUserId: 'alice',
            launch: { ...binding.launch, cwd: join(root, 'gone') },
          },
          ...form,
        })
      );

    const entries = entriesOf(await check());

    expect(entries.map(entry => entry.bindingId)).toEqual(['clock', 'ended']);
    for (const { problems, fix } of entries) {
      expect(problems).toEqual([
        expect.stringContaining("unknown run-as user 'alice'"),
        expect.stringContaining('does not exist'),
      ]);
      expect(fix).toContain('`archon trigger whoami`');
      // The other problem's remedy is not lost behind the first one's.
      expect(fix).toContain(`restore the directory ${join(root, 'gone')}`);
    }
  });
});

test('reports a timer that omits a required input, naming it', async () => {
  const { root, config, installTimer, check } = await fixture();
  const path = join(root, 'timer.json');
  await writeFile(path, JSON.stringify(config({})));
  await installTimer(path);

  // A config outside the triggers directory is fixed in place, never
  // by `trigger remove`, which reaches only the registered directory.
  const [timer] = (await check()).bindings;
  expect(timer?.problems).toEqual(["Workflow 'stage' requires input 'a'."]);
  expect(timer?.fix).toBe(`correct what the problem names in ${path}`);
  expect(timer?.fix).not.toContain('archon trigger remove');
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

describe('an installed timer whose file has no `schedule`', () => {
  const CLOCK = { clock: { at: '08:00', days: 'daily', timeZone: 'UTC' } };
  test.each([
    ['clock', 'triggers', CLOCK, ' besides its `clock`,'],
    ['on', 'triggers', { on: { runFailed: { workflowName: 'plan' } } }, ' besides its `on`,'],
    ['no start form', 'triggers', {}, ','],
    ['clock, outside the triggers directory', 'elsewhere', CLOCK, ' besides its `clock`,'],
  ])('is a problem until it is removed: %s', async (_, directory, form, besides) => {
    const { root, archonHome, config, installTimer, check, schedules, removeByHand, timerPrefix } =
      await fixture();
    await writeFile(join(root, 'project', '.archon', 'workflows', 'plan.yaml'), PLAN);
    await mkdir(join(archonHome, directory), { recursive: true });
    const path = join(archonHome, directory, 'rule.json');
    await writeFile(path, JSON.stringify(config({ a: 1 })));
    await installTimer(path);
    expect((await check()).exitCode).toBe(0);

    await writeFile(path, JSON.stringify({ ...config({ a: 1 }, false), ...form }));
    const moved = await check();

    expect(moved.exitCode).toBe(1);
    const [leftover, ...others] = moved.bindings.filter(({ problems }) => problems.length > 0);
    expect(others).toEqual([]);
    expect(leftover).toMatchObject({ file: path, bindingId: 'timer' });
    expect(leftover?.timer).toStartWith(timerPrefix);
    expect(leftover?.problems).toEqual([
      `timer ${leftover?.timer} still fires ${path}${besides} but the file has no \`schedule\``,
    ]);
    expect(leftover?.fix).toContain(removeByHand);
    expect(leftover?.fix).not.toContain('trigger remove');

    await removeNativeSchedule({ id: 'timer', archonHome }, schedules);
    expect((await check()).exitCode).toBe(0);
  });

  test("is listed once per job, apart from the file's own problem and fix", async () => {
    const { archonHome, config, installTimer, check } = await fixture();
    const path = join(archonHome, 'triggers', 'fire-only.json');
    await writeFile(path, JSON.stringify(config({ b: 1 }, false)));
    await installTimer(path, '--config', 'first');
    await installTimer(path, '--config', 'second');

    const [own, ...leftover] = (await check()).bindings;

    expect(own).toMatchObject({
      timer: null,
      problems: [expect.stringContaining("does not declare input 'b'")],
      fix: expect.stringContaining('archon trigger add <copy>'),
    });
    expect(leftover).toHaveLength(2);
    expect(new Set(leftover.map(({ timer }) => timer)).size).toBe(2);
    // Each fix removes the job its own entry names.
    for (const { timer, fix } of leftover)
      expect(fix).toContain(basename(timer ?? '').replace(/\.[^.]+$/, ''));
  });
});

test('a fire-only file may leave a required input to --inputs, but not pass an undeclared one', async () => {
  const { archonHome, config, check } = await fixture();
  const path = join(archonHome, 'triggers', 'fire-only.json');
  await writeFile(path, JSON.stringify(config({}, false)));
  const clean = await check();
  expect(clean.bindings).toEqual([expect.objectContaining({ file: path, problems: [] })]);
  expect(clean.exitCode).toBe(0);

  await writeFile(path, JSON.stringify(config({ b: 1 }, false)));
  const [registered] = (await check()).bindings;
  expect(registered?.problems).toEqual([expect.stringContaining("does not declare input 'b'")]);
  expect(registered?.fix).toContain(`in a copy of ${path} that keeps its name`);
  expect(registered?.fix).toContain('archon trigger add');
  expect(registered?.fix).not.toContain('remove');

  const pack = { key: 'kit', repository: 'github.com/acme/widgets', binding: 'b' };
  await writeFile(path, JSON.stringify({ ...config({ b: 1 }, false), pack }));
  const [packed] = (await check()).bindings;
  expect(packed?.fix).toStartWith(
    'archon pack bindings kit --repo github.com/acme/widgets --apply'
  );
  expect(packed?.fix).not.toContain('remove');
});

test('a clock rule must give every required input but the scheduled one', async () => {
  const { archonHome, config, check } = await fixture();
  const path = join(archonHome, 'triggers', 'clock.json');
  const clock = { at: '08:00', days: 'daily', timeZone: 'UTC' };
  const place = (clock: object) => writeFile(path, JSON.stringify({ ...config({}, false), clock }));
  await place(clock);
  expect((await check()).bindings[0]).toMatchObject({
    clock,
    problems: ["Workflow 'stage' requires input 'a'."],
  });
  await place({ ...clock, input: 'a' });
  expect((await check()).bindings[0]).toMatchObject({ problems: [] });

  // One that does not read is listed once, with what is wrong.
  await place({ ...clock, timeZone: '+01:00' });
  const broken = await check();
  expect(broken.bindings).toEqual([]);
  expect((broken as unknown as { unread: unknown }).unread).toEqual([
    {
      file: path,
      reason: expect.stringContaining('clock.timeZone'),
      fix: 'archon trigger remove timer',
    },
  ]);
});

test('an attention rule must name its gap, stand alone, be of a project and give every other input', async () => {
  const { root, archonHome, host, config, check } = await fixture();
  const path = join(archonHome, 'triggers', 'look.json');
  const place = (attention: object, beside: object = {}) =>
    writeFile(path, JSON.stringify({ ...config({}, false), attention, ...beside }));
  const unread = async () => (await check()) as unknown as { unread: { reason: string }[] };
  const gap = { minIntervalSeconds: 3600 };

  await place(gap);
  const project = join(root, 'project');
  expect((await check()).bindings[0]).toMatchObject({
    attention: gap,
    problems: [expect.stringContaining('is not a registered project')],
    fix: `archon project add --path ${project}`,
  });
  await host.records.codebases.createCodebase({ name: 'p', default_cwd: project, kind: 'folder' });
  expect((await check()).bindings[0]?.problems).toEqual(["Workflow 'stage' requires input 'a'."]);
  await place({ ...gap, input: 'a' });
  expect((await check()).bindings[0]?.problems).toEqual([]);

  await place({});
  expect((await unread()).unread).toMatchObject([
    { reason: expect.stringContaining('attention.minIntervalSeconds: must be the shortest time') },
  ]);
  await place(gap, { clock: { at: '08:00', days: 'daily', timeZone: 'UTC' } });
  expect((await unread()).unread).toMatchObject([
    { reason: expect.stringContaining('attention: A trigger has either a clock or attention') },
  ]);
});

test('refuses a run-failed file that restarts the workflow whose failure fires it', async () => {
  const { root, archonHome, config, check } = await fixture();
  await writeFile(
    join(root, 'project', '.archon', 'workflows', 'other.yaml'),
    WORKFLOW.replace('name: stage', 'name: other')
  );
  const path = join(archonHome, 'triggers', 'retry.json');
  const retry = async (workflowName: string) => {
    const file = config({ a: 1 }, false);
    file.binding.launch.workflowName = workflowName;
    await writeFile(
      path,
      JSON.stringify({ ...file, on: { runFailed: { workflowName: 'stage' } } })
    );
    const { exitCode, ...listed } = (await check()) as {
      runFailed?: { file: string; problems: string[] }[];
      exitCode: number;
    };
    return { problems: listed.runFailed?.find(entry => entry.file === path)?.problems, exitCode };
  };

  // Otherwise valid: starting another workflow on the failure is no problem.
  expect(await retry('other')).toEqual({ problems: [], exitCode: 0 });
  const restart = await retry('stage');
  expect(restart.problems).toHaveLength(1);
  expect(restart.exitCode).toBe(1);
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

describe('a rule on each event of a workflow with two outcomes', () => {
  /** `check` with one rule per event given, each starting `stage` with the ended run's `input`. */
  const checkRules = async (events: Record<string, Record<string, unknown>>, input: string) => {
    const { root, archonHome, config, check } = await fixture();
    await writeFile(
      join(root, 'project', '.archon', 'workflows', 'plan.yaml'),
      PLAN.replace('description: Plan\n', 'description: Plan\ninputs:\n  issue: {}\n').replace(
        'enum: [planned]',
        'enum: [planned, blocked]'
      )
    );
    for (const [event, fields] of Object.entries(events))
      await writeFile(
        join(archonHome, 'triggers', `${event}.json`),
        JSON.stringify({
          ...config({}, false),
          sourceInstanceId: event,
          on: { [event]: { workflowName: 'plan', ...fields, inputs: { a: { input } } } },
        })
      );
    return (await check()) as unknown as Record<string, { problems: string[] }[]> & {
      stops: { workflow: string; outcome: string }[];
      exitCode: number;
    };
  };

  test('an input the workflow does not declare is one sentence for all three', async () => {
    const checked = await checkRules(
      { runEnded: { outcome: 'planned' }, runFailed: {}, asksSettled: { settled: 'answered' } },
      'isue'
    );
    for (const event of ['runEnded', 'runFailed', 'asksSettled'])
      expect(checked[event]?.map(entry => entry.problems)).toEqual([
        ["input 'a' reads 'isue', which 'plan' does not declare"],
      ]);
    expect(checked.exitCode).toBe(1);
  });

  test('a runFailed rule alone lists the outcomes nothing follows, and fails nothing', async () => {
    const { stops, exitCode } = await checkRules({ runFailed: {} }, 'issue');
    expect(stops.map(({ workflow, outcome }) => [workflow, outcome])).toEqual([
      ['plan', 'planned'],
      ['plan', 'blocked'],
    ]);
    expect(exitCode).toBe(0);
  });
});

test("a pack's rule collides with no other pack's, and one on a workflow of no pack is a problem", async () => {
  const { root, archonHome, config, check } = await fixture();
  for (const key of ['a', 'b']) {
    const pack = join(root, key, '.archon', 'workflows', key);
    for (const folder of ['.pack', 'plan', 'stage'])
      await mkdir(join(pack, folder), { recursive: true });
    await writeFile(join(pack, '.pack', 'pack.yaml'), '{}\n');
    await writeFile(join(pack, 'plan', 'plan.yaml'), PLAN);
    await writeFile(join(pack, 'stage', 'stage.yaml'), WORKFLOW);
  }
  await writeFile(join(root, 'project', '.archon', 'workflows', 'plan.yaml'), PLAN);
  const rule = async (key: string, source: { discoveryCwd?: string }): Promise<void> => {
    const { binding, ...rest } = config({ a: 1 }, false);
    const launch = { ...binding.launch, ...source, isolation: { kind: 'default' } };
    await writeFile(
      join(archonHome, 'triggers', `${key}.json`),
      JSON.stringify({
        ...rest,
        sourceInstanceId: key,
        pack: { key, repository: 'github.com/acme/widgets', binding: 'stage' },
        binding: { ...binding, bindingId: key, launch },
        on: { runEnded: { workflowName: 'plan', outcome: 'planned' } },
      })
    );
  };
  await rule('a', { discoveryCwd: join(root, 'a') });
  await rule('b', { discoveryCwd: join(root, 'b') });
  // Read from the project, whose `plan` is of no pack.
  await rule('c', {});

  const { runEnded, exitCode } = (await check()) as unknown as {
    runEnded: { problems: string[] }[];
    exitCode: number;
  };

  expect(runEnded.map(({ problems }) => problems.length)).toEqual([0, 0, 1]);
  expect(exitCode).toBe(1);
});

test("a rule on 'expired' starts only where the asking workflow has a deadline", async () => {
  const { root, archonHome, config, check } = await fixture();
  const workflows = join(root, 'project', '.archon', 'workflows');
  for (const [name, deadline] of [
    ['timed', ', deadline_ms: 60000'],
    ['open', ''],
  ] as const) {
    await writeFile(
      join(workflows, `${name}.yaml`),
      `name: ${name}
description: Asks
returns: { node: one, asks: asks, options: [{ id: go, does: d, cost: c }, { id: stop, does: d, cost: c }]${deadline} }
nodes:
  - id: one
    bash: echo '{"asks":[]}'
    output_format: { type: object, properties: {} }
`
    );
    const { binding, ...rest } = config({ a: 1 }, false);
    await writeFile(
      join(archonHome, 'triggers', `${name}.json`),
      JSON.stringify({
        ...rest,
        sourceInstanceId: name,
        binding: {
          ...binding,
          bindingId: name,
          launch: { ...binding.launch, isolation: { kind: 'default' } },
        },
        on: { asksSettled: { workflowName: name, settled: 'answered', option: 'expired' } },
      })
    );
  }
  const { asksSettled } = (await check()) as unknown as {
    asksSettled: { sourceInstanceId: string; problems: string[] }[];
  };
  expect(
    asksSettled.map(({ sourceInstanceId, problems }) => [sourceInstanceId, problems.length])
  ).toEqual([
    ['open', 1],
    ['timed', 0],
  ]);
});

/** The whole report on valid and invalid rules of each kind, and on rules that collide. */
test('reports every kind of `on` rule, alone and beside the others, entry by entry', async () => {
  const { root, archonHome, user, check } = await fixture();
  const project = join(root, 'project');
  const gone = join(root, 'gone');
  const pathOf = (id: string): string => join(archonHome, 'triggers', `${id}.json`);
  const workflow = (name: string, extra = '') =>
    writeFile(
      join(project, '.archon', 'workflows', `${name}.yaml`),
      `name: ${name}\ndescription: A stage\n${extra}nodes:\n  - id: one\n    bash: echo one\n`
    );
  await writeFile(join(project, '.archon', 'workflows', 'plan.yaml'), PLAN);
  for (const stage of ['one', 'two', 'three']) await workflow(stage);
  await workflow('fixed', 'worktree: { enabled: false }\n');

  const plan = { workflowName: 'plan' };
  const planned = { ...plan, outcome: 'planned' };
  const answered = { ...plan, settled: 'answered' };
  const withdrawn = { ...plan, settled: 'withdrawn' };
  const inputs = { b: { input: 'i' } };
  const shared = (event: string, id: string) =>
    `binds the same ${event} to the same stage as ${pathOf(id)}: the stage starts once per file on the item`;
  const chosen = (id: string) =>
    `starts when option 'go' is chosen, as ${pathOf(id)} also does: both start on that answer`;
  const inPlace = (checkout: string, run: string) => [
    `workflow 'fixed' runs in place (worktree.enabled: false), so it leaves no checkout for checkout: ${checkout}`,
    `workflow 'fixed' runs in place (worktree.enabled: false), so it cannot take the ${run} run's checkout`,
    "Workflow 'fixed' declares no inputs; a trigger cannot pass event-mapped input 'b'. Declare them under 'inputs:' in the workflow.",
  ];
  const noCheckout = `binding.launch.cwd '${gone}' does not exist, so this binding never starts`;
  const unknownUser =
    "the binding names unknown run-as user 'nobody', so this install refuses every new start of it";

  /** One remedy per kind of problem; only what is gone or doubled offers a removal. */
  const remedyOf = (problem: string, id: string): string => {
    const inCopy = `in a copy of ${pathOf(id)} that keeps its name, then archon trigger add <copy>`;
    const unwanted = `; when nobody wants this rule any more, archon trigger remove ${id}`;
    if (problem === unknownUser)
      return `set runAsUserId to a user this install knows (on the CLI: \`archon trigger whoami\` prints yours) ${inCopy}`;
    if (problem === noCheckout)
      return `restore the directory ${gone}, or set binding.launch.cwd to one that exists ${inCopy}${unwanted}`;
    if (problem === "workflow 'missing' is not in this project")
      return `make workflow 'missing' load where the rule reads it (restore or repair it), or name another workflow ${inCopy}${unwanted}`;
    if (problem.startsWith('binds the same ') || problem.startsWith('starts when option '))
      return `keep only one of the files the problem names, and if that is not this one, archon trigger remove ${id}; or, to keep both, change what starts this rule ${inCopy}`;
    return `correct what the problem names ${inCopy}`;
  };

  /** What each file starts, on what, and the problems reported for it, by kind in file order. */
  type Rule = {
    starts: string;
    on: Record<string, unknown>;
    problems?: string[];
    runAsUserId?: string;
    cwd?: string;
  };
  const rules: Record<'runEnded' | 'runFailed' | 'asksSettled', Record<string, Rule>> = {
    runEnded: {
      'ended-1': { starts: 'one', on: planned, problems: [shared('outcome', 'ended-2')] },
      'ended-2': { starts: 'one', on: planned, problems: [shared('outcome', 'ended-1')] },
      'ended-3-linked': {
        starts: 'one',
        on: { ...planned, linked: { kind: 'part_of', holder: 'from' } },
      },
      'ended-4-self': {
        starts: 'plan',
        on: planned,
        problems: [
          "binding starts 'plan', the workflow whose end fires it: each run that completes with 'planned' starts another on the same item",
        ],
      },
      'ended-5-invalid': {
        starts: 'fixed',
        on: { workflowName: 'fixed', outcome: 'x', inputs, checkout: 'ended-run' },
        problems: [
          "workflow 'fixed' declares no returns.outcome",
          ...inPlace('ended-run', 'ended'),
          "binding starts 'fixed', the workflow whose end fires it: each run that completes with 'x' starts another on the same item",
        ],
      },
      'ended-6-outcome': {
        starts: 'two',
        on: { ...plan, outcome: 'plannned' },
        problems: ["outcome 'plannned' is not one 'plan' completes with ('planned')"],
      },
      'ended-7-gone': { starts: 'one', on: planned, cwd: gone, problems: [noCheckout] },
    },
    runFailed: {
      'failed-1': { starts: 'one', on: plan, problems: [shared('failure', 'failed-2')] },
      'failed-2': { starts: 'one', on: plan, problems: [shared('failure', 'failed-1')] },
      'failed-3-valid': { starts: 'two', on: plan },
      'failed-4-self': {
        starts: 'plan',
        on: plan,
        problems: [
          "binding starts 'plan', the workflow whose failure fires it: each run that fails starts another on the same item",
        ],
      },
      // Its definitions are not read, so only the user is reported.
      'failed-5-unread': {
        starts: 'two',
        on: { workflowName: 'two' },
        runAsUserId: 'nobody',
        problems: [unknownUser],
      },
      'failed-6-invalid': {
        starts: 'fixed',
        on: { workflowName: 'fixed', inputs, checkout: 'ended-run' },
        problems: [
          "input 'b' reads 'i', which 'fixed' does not declare",
          ...inPlace('ended-run', 'failed'),
          "binding starts 'fixed', the workflow whose failure fires it: each run that fails starts another on the same item",
        ],
      },
      'failed-7-missing': {
        starts: 'three',
        on: { workflowName: 'missing' },
        problems: ["workflow 'missing' is not in this project"],
      },
    },
    asksSettled: {
      'settled-1': {
        starts: 'one',
        on: answered,
        problems: [
          shared('settlement', 'settled-2-any'),
          chosen('settled-5-option'),
          chosen('settled-6-option'),
        ],
      },
      'settled-2-any': {
        starts: 'one',
        on: { ...plan, settled: 'any' },
        problems: [
          shared('settlement', 'settled-1'),
          chosen('settled-5-option'),
          chosen('settled-6-option'),
        ],
      },
      'settled-3-valid': { starts: 'two', on: withdrawn },
      // Starting the asking workflow again is the intended use.
      'settled-4-self': { starts: 'plan', on: withdrawn },
      'settled-5-option': {
        starts: 'three',
        on: { ...answered, option: 'go' },
        problems: [chosen('settled-1'), chosen('settled-2-any'), chosen('settled-6-option')],
      },
      // Starts the same stage too: its option is what is reported, not the stage.
      'settled-6-option': {
        starts: 'three',
        on: { ...answered, option: 'go' },
        problems: [chosen('settled-1'), chosen('settled-2-any'), chosen('settled-5-option')],
      },
      'settled-7-invalid': {
        starts: 'fixed',
        on: { workflowName: 'fixed', settled: 'withdrawn', inputs, checkout: 'asking-run' },
        problems: ["workflow 'fixed' declares no returns.asks", ...inPlace('asking-run', 'asking')],
      },
      'settled-8-gone': {
        starts: 'one',
        on: { ...answered, option: 'go' },
        cwd: gone,
        problems: [noCheckout],
      },
    },
  };
  const expected: Record<string, unknown> = {
    counts: { runEnded: 7, runFailed: 7, asksSettled: 8 },
  };
  for (const [kind, files] of Object.entries(rules)) {
    const entries: unknown[] = [];
    expected[kind] = entries;
    for (const [id, rule] of Object.entries(files)) {
      const { starts, on, problems = [], runAsUserId = user.id, cwd = project } = rule;
      const binding = {
        bindingId: id,
        bindingRevision: null,
        hostId: 'host',
        runAsUserId,
        resource: 'stage',
        overlap: 'queue',
        launch: { cwd, workflowName: starts, inputs: {}, isolation: { kind: 'default' } },
      };
      await writeFile(
        pathOf(id),
        JSON.stringify({ version: 1, sourceInstanceId: id, binding, on: { [kind]: on } })
      );
      const fix = [...new Set(problems.map(problem => remedyOf(problem, id)))].join('\n');
      entries.push({
        file: pathOf(id),
        sourceInstanceId: id,
        bindingId: id,
        hostId: 'host',
        [kind]: on,
        workflowName: starts,
        cwd,
        problems,
        ...(problems.length > 0 ? { fix } : {}),
      });
    }
  }

  const checked = (await check()) as unknown as Record<string, unknown>;

  expect(checked.exitCode).toBe(1);
  expect(checked.unread).toEqual([]);
  // As text, so the order of the keys counts too: of the report, the counts and each entry.
  const text = (value: unknown): string => JSON.stringify(value, null, 2);
  const reported = Object.entries(checked).filter(([key]) => key in expected);
  expect(text(Object.fromEntries(reported))).toBe(text(expected));
});

/** A source plugin that observes, and describes each of its bindings. */
const OBSERVER = `export default ({ bindings }) => ({
  receive: async () => ({ status: 'rejected', reason: 'unauthenticated' }),
  observe: async () => ({ acceptances: [], unserved: [], failed: [] }),
  bindings: bindings.map(({ binding: { bindingId, cwd } }) => ({
    bindingId, event: 'label', workflow: 'stage', cwd, delivered: false, reads: [{ kind: 'wait' }],
  })),
});\n`;

/** An owned source that observes, with one binding; returns the binding's file. */
async function observingSource(root: string): Promise<string> {
  const module = join(root, 'source.mjs');
  await writeFile(module, OBSERVER);
  const files = await writeEventFiles([
    {
      sourceInstanceId: 'github',
      module,
      config: {},
      observe: { everySeconds: 60 },
      bindings: [{ binding: { bindingId: 'order', cwd: join(root, 'project') } }],
    },
  ]);
  return files.order ?? '';
}

/** The pid of a process that has ended, as a record of an earlier waker holds. */
const endedPid = (): number => Bun.spawnSync([process.execPath, '--version']).pid;

test('names the observing sources nothing watches with the fix, and the watcher once installed', async () => {
  const { root, check, schedules } = await fixture();
  expect((await check()).events.wakeJob).toBeUndefined();
  await observingSource(root);

  const unwatched = await check();
  expect(unwatched.events.wakeJob).toEqual({
    watcher: { installed: false, registered: false },
    unwatched: true,
    fix: expect.stringContaining('Run archon workflow wake schedule install.'),
  });
  // A report, not a binding problem: the check still passes.
  expect(unwatched.exitCode).toBe(0);

  await installNativeSchedule(workflowWakeScheduleConfig(), schedules);
  const watched = await check();
  expect(watched.events.wakeJob).toEqual({
    watcher: { installed: true, registered: true },
    unwatched: false,
  });
  expect(watched.exitCode).toBe(0);

  // The job discards the watcher's output; a failed last pass is reported, still not an error.
  const lastPass = wakeLastPassPath();
  await mkdir(dirname(lastPass), { recursive: true });
  const failed = {
    at: '2026-11-23T21:30:00.000Z',
    pid: endedPid(),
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
  expect(failing.events.wakeJob).toEqual({
    watcher: { installed: true, registered: true, lastPass: failed },
    unwatched: false,
    problem:
      "The wake watcher runs, but its last pass, at 2026-11-23T21:30:00.000Z, failed: Webhook source 'github' resolved an unknown run-as user.",
  });
  expect(failing.exitCode).toBe(0);

  // The watcher passes now, but one before it exited with a failure: check names that exit.
  const lastExit = {
    at: '2026-11-23T21:29:00.000Z',
    pid: 42,
    code: 1,
    reason: 'uncaught exception: store closed',
  };
  await writeWakeLastPass(lastPass, { ...failed, ok: true, parts: {}, lastExit });
  expect((await check()).events.wakeJob?.problem).toBe(
    'The wake watcher runs, but its last pass, at 2026-11-23T21:30:00.000Z, succeeded. A watcher (pid 42) exited with code 1 at 2026-11-23T21:29:00.000Z: uncaught exception: store closed.'
  );

  // A watcher that could not write its record for a while and then wrote it again: the gap
  // is history in the record, not a current problem.
  const lastRecordFailure = {
    since: '2026-11-23T21:20:00.000Z',
    at: '2026-11-23T21:25:00.000Z',
    path: lastPass,
    error: 'ENOSPC: no space left on device',
  };
  await writeWakeLastPass(lastPass, { ...failed, ok: true, parts: {}, lastRecordFailure });
  const recovered = (await check()).events.wakeJob;
  expect(recovered?.problem).toBeUndefined();
  expect(recovered?.watcher).toMatchObject({ lastPass: { lastRecordFailure } });

  // A record that exists but fails validation is a problem, not "no pass recorded".
  await writeFile(lastPass, JSON.stringify({ ...failed, ok: 'yes' }));
  const unreadable = await check();
  expect(unreadable.events.wakeJob).toEqual({
    watcher: { installed: true, registered: true },
    unwatched: false,
    problem: expect.stringContaining(`its last-pass record ${lastPass} could not be read`),
  });
  expect(unreadable.exitCode).toBe(0);
});

test('advises reinstalling an installed wake job the scheduler has not loaded at its own interval', async () => {
  const { root, check, scheduler, schedules } = await fixture();
  await observingSource(root);
  await installNativeSchedule(workflowWakeScheduleConfig(120), schedules);
  scheduler.unloaded = true;

  // A bare install would render another definition than the installed one, which install refuses.
  expect((await check()).events.wakeJob).toMatchObject({
    watcher: { installed: true, registered: false },
    unwatched: true,
    fix: expect.stringContaining(
      'Run archon workflow wake schedule remove, then archon workflow wake schedule install --interval 120.'
    ),
  });
});

test('reports a loaded wake job whose executable is gone as watching nothing, though its last pass succeeded', async () => {
  const { root, check, schedules } = await fixture();
  await observingSource(root);
  const executable = join(root, 'archon');
  await writeFile(executable, '');
  const job = workflowWakeScheduleConfig(120);
  await installNativeSchedule(
    { ...job, programArguments: [executable, ...job.programArguments.slice(1)] },
    schedules
  );
  await mkdir(dirname(wakeLastPassPath()), { recursive: true });
  await writeWakeLastPass(wakeLastPassPath(), {
    at: '2026-11-23T21:30:00.000Z',
    pid: endedPid(),
    ok: true,
    parts: {},
  });
  expect((await check()).events.wakeJob).toMatchObject({ unwatched: false });

  await rm(executable);
  const gone = await check();
  expect(gone.events.wakeJob).toMatchObject({
    watcher: { installed: true, registered: true },
    unwatched: true,
  });
  expect(gone.events.wakeJob?.fix).toContain(executable);
  expect(gone.events.wakeJob?.fix).toContain(
    'archon workflow wake schedule remove, then archon workflow wake schedule install --interval 120'
  );
  expect(gone.events.wakeJob?.fix).toContain(
    'read only while a watcher that started earlier is still running, or while'
  );
  // A report, not a binding problem: the check still passes.
  expect(gone.exitCode).toBe(0);
});

test('sees the wake watcher, and removes it, under another spelling of the home', async () => {
  const { root, archonHome, check, schedules } = await fixture();
  await observingSource(root);
  const alias = join(root, 'home-link');
  await symlink(archonHome, alias, 'junction');
  process.env.ARCHON_HOME = alias;
  const { path } = await installNativeSchedule(workflowWakeScheduleConfig(120), schedules);
  const jobs = async (): Promise<string[]> => readdir(dirname(path));
  // The installed job's watcher records its pass.
  const lastPass = wakeLastPassPath(workflowWakeScheduleTarget());
  await mkdir(dirname(lastPass), { recursive: true });
  await writeWakeLastPass(lastPass, {
    at: '2026-11-23T21:30:00.000Z',
    pid: endedPid(),
    ok: true,
    parts: {},
  });

  process.env.ARCHON_HOME = `${archonHome}${sep}`;
  // The job records the resolved home: the symlink it was installed under and the home it
  // points at are two paths, so the second is refused, never a second job.
  const installed = await jobs();
  const refusal = await installNativeSchedule(workflowWakeScheduleConfig(120), schedules).then(
    () => '',
    (error: unknown) => (error as Error).message
  );
  expect(refusal).toContain(`ARCHON_HOME (installed: ${alias};`);
  expect(commandsIn(refusal)).toEqual([
    'archon workflow wake schedule remove',
    'archon workflow wake schedule install --interval 120',
  ]);
  expect(await jobs()).toEqual(installed);
  expect((await check()).events.wakeJob).toMatchObject({ unwatched: false });
  process.env.ARCHON_HOME = archonHome;
  expect(await removeNativeSchedule(workflowWakeScheduleTarget(), schedules)).toBe(true);
  expect(await Bun.file(path).exists()).toBe(false);
});

describe('trigger check on the event files', () => {
  /** What `check` says now, giving a running watcher `settleMs` to read a changed file. */
  async function checkEvents(schedules: NativeScheduleOptions, settleMs = 0) {
    let exitCode = 0;
    const host = await hostForTest();
    const { stderr } = await captureStreams(async () => {
      exitCode = await checkTriggers(host, schedules, { requireBindings: false, settleMs });
    });
    return { exitCode, stderr };
  }

  /** A watcher in this process over the owned files, recording what it runs on each pass. */
  function watcher() {
    const set = createEventSet({ host: 'wake', bundled: {} });
    const record = eventWatcherRecorder('watch', []);
    return { pass: async () => record.pass(await set.refresh(), []), stop: () => record.stop() };
  }

  test('fails naming a running watcher that runs another set, and how it differs, until it reads the change', async () => {
    const { root, schedules } = await fixture();
    const order = await observingSource(root);
    const watch = watcher();
    await watch.pass();
    expect(await checkEvents(schedules)).toMatchObject({ exitCode: 0 });

    const document = JSON.parse(await readFile(order, 'utf8')) as object;
    await writeFile(order, JSON.stringify({ ...document, settings: { label: 'urgent' } }));
    const added = join(dirname(order), 'added.json');
    await writeFile(
      added,
      JSON.stringify({
        version: 1,
        sourceInstanceId: 'github',
        binding: { bindingId: 'added', cwd: root },
      })
    );
    const behind = await checkEvents(schedules);
    expect(behind.exitCode).toBe(1);
    expect(behind.stderr).toContain(`a wake watch started by hand (pid ${String(process.pid)}`);
    expect(behind.stderr).toContain(`it read an earlier version of ${order}`);
    expect(behind.stderr).toContain(`it has not read ${added}`);

    // One that reads the change while the check waits for it is no fault.
    const pass = setTimeout(() => void watch.pass(), 200);
    expect(await checkEvents(schedules, 5_000)).toMatchObject({ exitCode: 0 });
    clearTimeout(pass);

    await rm(added);
    expect((await checkEvents(schedules)).stderr).toContain(`it still has ${added}, which is gone`);
    // A watcher that ended runs nothing, whatever it had read.
    await watch.stop();
    expect(await checkEvents(schedules)).toMatchObject({ exitCode: 0 });
  });

  test('says nothing of a watcher on another host that has gone quiet or whose process is gone', async () => {
    const { root, archonHome, schedules } = await fixture();
    await observingSource(root);
    const directory = join(archonHome, 'event-watchers');
    await mkdir(directory);
    const record = async (name: string, over: object) =>
      writeFile(
        join(directory, `${name}.json`),
        JSON.stringify({
          ...{ host: hostname(), pid: endedPid(), instance: name, kind: 'server' },
          ...{ startedAt: new Date().toISOString(), at: new Date().toISOString() },
          ...{ files: [], notices: [], bindings: [], ...over },
        })
      );
    await record('gone', {});
    await record('quiet', { host: 'elsewhere', at: new Date(Date.now() - 600_000).toISOString() });
    expect(await checkEvents(schedules)).toMatchObject({ exitCode: 0 });

    // One that wrote lately runs there, on none of the files configured here.
    await record('elsewhere', { host: 'elsewhere' });
    const behind = await checkEvents(schedules);
    expect(behind.exitCode).toBe(1);
    expect(behind.stderr).toContain('archon serve (pid');
    expect(behind.stderr).toContain('on elsewhere) runs another set');
  });

  test('names a running waker that keeps no event record as an older Archon', async () => {
    const { root, schedules } = await fixture();
    await observingSource(root);
    await mkdir(dirname(wakeLastPassPath()), { recursive: true });
    await writeWakeLastPass(wakeLastPassPath(), {
      ...{ at: new Date().toISOString(), pid: process.pid, ok: true, parts: {} },
    });
    const checked = await checkEvents(schedules);
    expect(checked.exitCode).toBe(1);
    expect(checked.stderr).toContain(
      `A waker (pid ${String(process.pid)}) runs an older Archon, which does not read the event files; restart it.`
    );
  });

  test('names a file that does not load by file and field, and still reads the others', async () => {
    const { root, check } = await fixture();
    const order = await observingSource(root);
    const broken = join(dirname(order), 'broken.json');
    await writeFile(
      broken,
      JSON.stringify({
        version: 1,
        sourceInstanceId: 'github',
        settings: { labels: ['x'] },
        binding: { bindingId: 'broken' },
      })
    );
    const checked = await check();
    expect(checked.exitCode).toBe(1);
    expect(checked.stderr).toContain(broken);
    expect(checked.stderr).toContain('settings');
    const listed = checked.events.projects.flatMap(({ events }) => events);
    expect(listed.find(({ bindingId }) => bindingId === 'order')).toMatchObject({ fault: null });
    expect(listed.find(({ bindingId }) => bindingId === 'broken')?.fault?.file).toBe(broken);
  });

  test('reports an event binding whose run-as user this install does not know', async () => {
    const { root, user, check } = await fixture();
    const order = await observingSource(root);
    const document = JSON.parse(await readFile(order, 'utf8')) as { binding: object };
    const runAs = async (runAsUserId: string) => {
      const launch = {
        ...{ cwd: join(root, 'project'), workflowName: 'stage', inputs: {} },
        isolation: { kind: 'in-place' },
      };
      const binding = { ...document.binding, runAsUserId, launch };
      await writeFile(order, JSON.stringify({ ...document, binding }));
      const { events, exitCode } = await check();
      const [listed] = events.projects.flatMap(project => project.events);
      return {
        exitCode,
        faults: events.faults.map(({ file }) => file),
        fault: listed?.fault?.file,
      };
    };
    expect(await runAs('nobody')).toEqual({ exitCode: 1, faults: [order], fault: order });
    expect(await runAs(user.id)).toEqual({ exitCode: 0, faults: [], fault: undefined });
  });

  test('an install that still names the old sources file, by variable or in the wake job, is told to move it', async () => {
    const { check, schedules } = await fixture();
    process.env.ARCHON_WEBHOOK_SOURCES = '/srv/sources.json';
    const named = await check();
    expect(named.exitCode).toBe(1);
    expect(named.stderr).toContain('ARCHON_WEBHOOK_SOURCES names this file');
    expect(named.stderr).toContain('Fix: archon event move.');

    process.env.ARCHON_WEBHOOK_SOURCES = ' ';
    expect((await check()).exitCode).toBe(0);
    const job = workflowWakeScheduleConfig();
    await installNativeSchedule(
      { ...job, programArguments: [...job.programArguments, '--sources', '/srv/job.json'] },
      schedules
    );
    const passed = await check();
    expect(passed.exitCode).toBe(1);
    expect(passed.events.oldSources).toMatchObject([
      { file: '/srv/job.json', fix: 'archon event move' },
    ]);
  });
});

describe('schedule finds the binding timer however ARCHON_HOME is spelled', () => {
  async function scheduleFixture() {
    const base = await fixture();
    // A space, a `$` and a `'`: the printed commands must pass the path as one literal argument.
    const path = join(base.root, "my $team's bindings", 'timer.json');
    await mkdir(dirname(path));
    const timerConfig = base.config({ a: 1 });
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
      const { stdout } = await captureStreams(() =>
        triggerCommand(base.host, 'schedule', [operation], options, { schedules: base.schedules })
      );
      return JSON.parse(stdout) as Record<string, unknown>;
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

    // The job records the resolved home, so the plain spelling is the same job, and a
    // symlink, which resolves to another path, is refused, never added, naming the home it
    // was installed with and the commands that replace it.
    process.env.ARCHON_HOME = archonHome;
    await schedule('install');
    expect(await timerFiles()).toEqual(installed);
    process.env.ARCHON_HOME = alias;
    const refusal = await schedule('install').then(
      () => '',
      (error: unknown) => (error as Error).message
    );
    expect(refusal).toContain(`ARCHON_HOME (installed: ${archonHome}; this install: ${alias})`);
    expect(commandsIn(refusal).map(argumentsOf)).toEqual([
      ['trigger', 'schedule', 'remove', '--config', path],
      ['trigger', 'schedule', 'install', '--config', path],
    ]);
    expect(await timerFiles()).toEqual(installed);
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
        keyed: false,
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
});

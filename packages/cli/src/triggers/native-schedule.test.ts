import { afterEach, describe, expect, it } from 'bun:test';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { archonCliInvocation, stableExecutable } from '@archon/paths/cli-command';
import { archonHomeIdentity } from '@archon/paths/home-identity';
import { removeTempTree } from '@archon/paths/test-utils';
import { wakeLastPassPath, writeWakeLastPass } from '@archon/core/workflows/wake-last-pass';
import {
  inspectNativeSchedule,
  installNativeSchedule,
  installedScheduleInterval,
  installedScheduleKey,
  replaceNativeSchedule,
  scheduleLabel,
  listNativeSchedules,
  NativeScheduleUnsupportedError,
  removeNativeSchedule,
  scheduledJob,
  scheduledJobEnvironment,
  SCHEDULE_KEY_ENV,
  type NativeScheduleConfig,
  type NativeScheduleOptions,
  type ScheduledJob,
} from './native-schedule';
import { shellWord } from '@archon/paths/shell-word';
import { readMacosLaunchAgent, renderMacosLaunchAgent } from './native-schedule-launchd';
import { renderSystemdUnits } from './native-schedule-systemd';
import { renderTaskDefinition, renderTaskWrapper } from './native-schedule-task-scheduler';
import { recordScheduleStart, scheduleStartRecordPath } from './schedule-start-record';
import { scheduledCliProgramArguments } from '../utils/cli-program-arguments';

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];
const LABEL = 'com.archon.trigger.source-refresh';
/** A launchd or systemd job needs POSIX paths, and a Windows host's scratch directories are not. */
const itOnPosixHost = it.skipIf(process.platform === 'win32');

afterEach(async () => {
  for (const root of tempRoots.splice(0)) await removeTempTree(root);
});

function config(overrides: Partial<NativeScheduleConfig> = {}): NativeScheduleConfig {
  return {
    id: 'source-refresh',
    programArguments: ['/opt/archon/bin/archon', 'trigger', 'fire', '--config', '/tmp/a&b.json'],
    workingDirectory: '/Users/example/Project <one>',
    archonHome: '/Users/example/.archon',
    path: '/Users/example/.bun/bin:/opt/homebrew/bin:/usr/bin:/bin',
    schedule: { intervalSeconds: 37, runAtLoad: false },
    output: 'log',
    keyed: false,
    removeCommand: 'archon trigger schedule remove --config /tmp/a&b.json',
    installCommand: 'archon trigger schedule install --config /tmp/a&b.json',
    ...overrides,
  };
}

async function scratchDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'archon-native-schedule-'));
  tempRoots.push(path);
  return path;
}

type SchedulerCommand = string[];

/** Records every scheduler command; `fails` decides which of them exit non-zero. */
function recorder(fails: (command: SchedulerCommand) => boolean = () => false): {
  commands: SchedulerCommand[];
  runCommand: NonNullable<NativeScheduleOptions['runCommand']>;
} {
  const commands: SchedulerCommand[] = [];
  return {
    commands,
    runCommand: async (executable, args) => {
      const command = [executable, ...args];
      commands.push(command);
      if (fails(command)) throw new Error(`${command.join(' ')} failed`);
      return '';
    },
  };
}

async function exists(path: string): Promise<boolean> {
  return readFile(path).then(
    () => true,
    () => false
  );
}

describe('scheduledJob', () => {
  it('rejects settings no scheduler can represent as the owned job', () => {
    expect(() => scheduledJob(config({ id: '../other-job' }))).toThrow('Native schedule id must');
    expect(() =>
      scheduledJob(config({ programArguments: ['archon', 'trigger', 'fire'] }), 'darwin')
    ).toThrow('executable must be an absolute path');
    expect(() =>
      scheduledJob(config({ schedule: { intervalSeconds: 0, runAtLoad: false } }))
    ).toThrow('positive integer');
    expect(() => scheduledJob(config({ path: '' }))).toThrow('PATH must not be empty');
  });

  it("checks absolute paths by the target platform's rules", () => {
    const windows = config({
      programArguments: ['C:\\archon\\archon.exe', 'trigger', 'fire'],
      workingDirectory: 'C:\\work',
      archonHome: 'C:\\Users\\me\\.archon',
    });
    expect(scheduledJob(windows, 'win32').label).toBe(LABEL);
    expect(() => scheduledJob(windows, 'linux')).toThrow('must be an absolute path');
  });
});

describe('scheduledJobEnvironment', () => {
  const envNames = (job: ScheduledJob): string[] =>
    Object.keys(scheduledJobEnvironment(job)).sort();
  const launchdEnvNames = (job: ScheduledJob): string[] => {
    const dict = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(
      renderMacosLaunchAgent(job)
    )?.[1];
    return [...(dict ?? '').matchAll(/<key>([^<]+)<\/key>/g)].map(match => match[1]).sort();
  };
  const systemdEnvNames = (job: ScheduledJob): string[] =>
    renderSystemdUnits(job)
      .service.split('\n')
      .filter(line => line.startsWith('Environment='))
      .map(line => /^Environment="([^=]+)=/.exec(line)?.[1] ?? '')
      .sort();
  const taskEnvNames = (job: ScheduledJob): string[] =>
    renderTaskWrapper(job)
      .split('\r\n')
      .filter(line => line.startsWith('set '))
      .map(line => /^set "([^=]+)=/.exec(line)?.[1] ?? '')
      .sort();
  const windowsConfig = (overrides: Partial<NativeScheduleConfig> = {}): NativeScheduleConfig =>
    config({
      programArguments: ['C:\\Program Files\\archon\\archon.exe', 'trigger', 'fire'],
      workingDirectory: 'C:\\Users\\me\\Project',
      archonHome: 'C:\\Users\\me\\.archon',
      path: 'C:\\Users\\me\\.bun\\bin;C:\\Windows\\System32',
      ...overrides,
    });

  it('declares the environment once and every backend renders exactly those variables', () => {
    const keyed = scheduledJob(config({ keyed: true }), 'darwin');
    expect(envNames(keyed)).toEqual(['ARCHON_HOME', 'ARCHON_SCHEDULE_KEY', 'PATH']);
    expect(launchdEnvNames(keyed)).toEqual(envNames(keyed));
    expect(systemdEnvNames(keyed)).toEqual(envNames(keyed));
    const keyedWindows = scheduledJob(windowsConfig({ keyed: true }), 'win32');
    expect(taskEnvNames(keyedWindows)).toEqual(envNames(keyedWindows));
    expect(envNames(keyedWindows)).toEqual(envNames(keyed));

    const unkeyed = scheduledJob(config(), 'darwin');
    expect(envNames(unkeyed)).toEqual(['ARCHON_HOME', 'PATH']);
    expect(launchdEnvNames(unkeyed)).toEqual(envNames(unkeyed));
    expect(systemdEnvNames(unkeyed)).toEqual(envNames(unkeyed));
    const unkeyedWindows = scheduledJob(windowsConfig(), 'win32');
    expect(taskEnvNames(unkeyedWindows)).toEqual(envNames(unkeyedWindows));
  });
});

describe('launchd', () => {
  const darwin = (directory: string, runCommand: NativeScheduleOptions['runCommand']) => ({
    platform: 'darwin' as const,
    uid: 501,
    launchAgentsDirectory: directory,
    runCommand,
  });

  it('renders escaped arguments as an argv array and logs output only when asked', () => {
    const plist = renderMacosLaunchAgent(scheduledJob(config(), 'darwin'));
    // launchd holds a job to the hash of the program it starts, which a release must not change.
    expect(plist).toMatch(/<array>\s*<string>\/bin\/sh<\/string>/);
    expect(plist).toContain('<string>/tmp/a&amp;b.json</string>');
    expect(plist).toContain('<string>/Users/example/Project &lt;one&gt;</string>');
    expect(plist).toContain('<integer>37</integer>');
    expect(plist).toContain('<false/>');
    expect(plist).not.toContain('<key>Program</key>');
    expect(plist).toContain('<key>StandardOutPath</key>');
    expect(plist).toContain(`<string>/Users/example/.archon/schedules/${LABEL}.log</string>`);

    const discarded = renderMacosLaunchAgent(scheduledJob(config({ output: 'discard' }), 'darwin'));
    expect(discarded).not.toContain('StandardOutPath');
    expect(discarded).not.toContain('StandardErrorPath');
  });

  it.skipIf(process.platform !== 'darwin')(
    'gives the job exactly ARCHON_HOME and the installing PATH, and the log, as macOS reads them',
    async () => {
      const directory = await scratchDirectory();
      const path = join(directory, 'job.plist');
      const pathWithMarkup = '/Users/example/tools & <bin>:/usr/bin';
      await writeFile(
        path,
        renderMacosLaunchAgent(scheduledJob(config({ path: pathWithMarkup }), 'darwin'))
      );
      const extract = async (key: string): Promise<unknown> =>
        JSON.parse(
          (await execFileAsync('/usr/bin/plutil', ['-extract', key, 'json', '-o', '-', path]))
            .stdout
        );
      expect(await extract('EnvironmentVariables')).toEqual({
        ARCHON_HOME: '/Users/example/.archon',
        PATH: pathWithMarkup,
      });
      for (const key of ['StandardOutPath', 'StandardErrorPath']) {
        const { stdout } = await execFileAsync('/usr/bin/plutil', ['-extract', key, 'raw', path]);
        expect(stdout.trim()).toBe(`/Users/example/.archon/schedules/${LABEL}.log`);
      }
    }
  );

  it.skipIf(process.platform !== 'darwin')(
    "runs the job's command with its arguments unchanged, as macOS reads them",
    async () => {
      const directory = await scratchDirectory();
      const command = join(directory, 'print arguments');
      await writeFile(command, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
      const given = ['two words', '$HOME `id` $(id)', `"q" 'x' \\`, 'a&b <c>', '--flag=*'];
      const path = join(directory, 'job.plist');
      await writeFile(
        path,
        renderMacosLaunchAgent(
          scheduledJob(config({ programArguments: [command, ...given] }), 'darwin')
        )
      );
      const { stdout } = await execFileAsync('/usr/bin/plutil', [
        ...['-extract', 'ProgramArguments', 'json', '-o', '-', path],
      ]);
      const [program, ...args] = JSON.parse(stdout) as [string, ...string[]];
      expect((await execFileAsync(program, args)).stdout.trimEnd().split('\n')).toEqual(given);
    }
  );

  itOnPosixHost(
    'reads and removes a job an earlier release installed, and refuses to install over it',
    async () => {
      const directory = await scratchDirectory();
      const archonHome = await scratchDirectory();
      const path = join(directory, `${LABEL}.plist`);
      // That release let launchd start archon itself.
      const earlier = `<plist version="1.0"><dict>
        <key>ProgramArguments</key>
        <array><string>/opt/archon/bin/archon</string><string>trigger</string><string>fire</string>
          <string>--config</string><string>/tmp/a&amp;b.json</string></array>
        <key>EnvironmentVariables</key>
        <dict><key>ARCHON_HOME</key><string>${archonHome}</string></dict>
        <key>StartInterval</key><integer>37</integer>
      </dict></plist>`;
      await writeFile(path, earlier);
      const { commands, runCommand } = recorder();
      const scheduler = darwin(directory, runCommand);
      const job = config({ archonHome });

      expect(await listNativeSchedules(archonHome, scheduler)).toEqual([
        expect.objectContaining({ label: LABEL, programArguments: [...job.programArguments] }),
      ]);
      await expect(installNativeSchedule(job, scheduler)).rejects.toThrow(
        /Refusing to replace.*trigger schedule remove.*trigger schedule install/
      );
      expect(commands).toEqual([]);
      expect(await readFile(path, 'utf8')).toBe(earlier);

      expect(await removeNativeSchedule(job, scheduler)).toBe(true);
      expect(await exists(path)).toBe(false);
    }
  );

  itOnPosixHost('installs and removes only the exact owned launch agent', async () => {
    const directory = await scratchDirectory();
    const archonHome = await scratchDirectory();
    const { commands, runCommand } = recorder();
    const job = config({ archonHome });

    const installed = await installNativeSchedule(job, darwin(directory, runCommand));
    const path = join(directory, `${LABEL}.plist`);
    expect(installed).toEqual({ path, log: join(archonHome, 'schedules', `${LABEL}.log`) });
    expect(await readFile(path, 'utf8')).toBe(renderMacosLaunchAgent(scheduledJob(job)));
    expect(commands).toEqual([['/bin/launchctl', 'bootstrap', 'gui/501', path]]);

    expect(await removeNativeSchedule(job, darwin(directory, runCommand))).toBe(true);
    expect(commands.slice(1)).toEqual([
      ['/bin/launchctl', 'print', `gui/501/${LABEL}`],
      ['/bin/launchctl', 'bootout', 'gui/501', path],
    ]);
    expect(await exists(path)).toBe(false);
  });

  itOnPosixHost(
    'refuses to replace a different configuration under the same owned id',
    async () => {
      const directory = await scratchDirectory();
      const path = join(directory, `${LABEL}.plist`);
      await writeFile(path, 'user-owned or stale contents');
      const { commands, runCommand } = recorder();

      await expect(
        installNativeSchedule(
          config({ archonHome: await scratchDirectory() }),
          darwin(directory, runCommand)
        )
      ).rejects.toThrow(/Refusing to replace.*archon trigger schedule remove/);
      expect(commands).toEqual([]);
      expect(await readFile(path, 'utf8')).toBe('user-owned or stale contents');
    }
  );

  itOnPosixHost(
    'names a changed PATH, and why the job records it, when that is what differs',
    async () => {
      const directory = await scratchDirectory();
      const archonHome = await scratchDirectory();
      const { runCommand } = recorder();
      await installNativeSchedule(config({ archonHome }), darwin(directory, runCommand));

      const refusal = await installNativeSchedule(
        config({ archonHome, path: '/usr/bin:/bin' }),
        darwin(directory, runCommand)
      ).then(
        () => '',
        (error: unknown) => (error as Error).message
      );
      expect(refusal).toContain('It differs in PATH (installed: /Users/example/.bun/bin:');
      expect(refusal).toContain("The job records the installing shell's PATH");
      expect(refusal).not.toContain('interval (');
    }
  );

  itOnPosixHost('rolls back a newly written plist when launchd rejects installation', async () => {
    const directory = await scratchDirectory();
    const { runCommand } = recorder(() => true);
    await expect(
      installNativeSchedule(
        config({ archonHome: await scratchDirectory() }),
        darwin(directory, runCommand)
      )
    ).rejects.toThrow('bootstrap');
    expect(await readdir(directory)).toEqual([]);
  });

  itOnPosixHost(
    'loads an identical plist launchd has not loaded, and leaves a loaded one alone',
    async () => {
      const directory = await scratchDirectory();
      const job = config({ archonHome: await scratchDirectory() });
      const path = join(directory, `${LABEL}.plist`);
      await writeFile(path, renderMacosLaunchAgent(scheduledJob(job)));

      const unloaded = recorder(command => command[1] === 'print');
      await installNativeSchedule(job, darwin(directory, unloaded.runCommand));
      expect(unloaded.commands).toEqual([
        ['/bin/launchctl', 'print', `gui/501/${LABEL}`],
        ['/bin/launchctl', 'bootstrap', 'gui/501', path],
      ]);

      const loaded = recorder();
      await installNativeSchedule(job, darwin(directory, loaded.runCommand));
      expect(loaded.commands).toEqual([['/bin/launchctl', 'print', `gui/501/${LABEL}`]]);
    }
  );

  itOnPosixHost(
    'removes a plist launchd has not loaded, and keeps one launchd refuses to unload',
    async () => {
      const directory = await scratchDirectory();
      const path = join(directory, `${LABEL}.plist`);
      await writeFile(path, 'installed');

      const refused = recorder(command => command[1] === 'bootout');
      await expect(
        removeNativeSchedule(config(), darwin(directory, refused.runCommand))
      ).rejects.toThrow('bootout');
      expect(await exists(path)).toBe(true);

      const unloaded = recorder(command => command[1] === 'print');
      expect(await removeNativeSchedule(config(), darwin(directory, unloaded.runCommand))).toBe(
        true
      );
      expect(unloaded.commands.map(command => command[1])).toEqual(['print']);
      expect(await exists(path)).toBe(false);
    }
  );

  itOnPosixHost(
    "reports the last start as launchd prints it, from the job's own lines",
    async () => {
      const directory = await scratchDirectory();
      await writeFile(join(directory, `${LABEL}.plist`), 'installed');
      const refusal = '\tlast exit reason = OS_REASON_CODESIGNING';
      // Every job's print has such a block, whatever became of its start.
      const nested =
        '\tresource coalition = {\n\t\tstate = running\n\t\tjob state = spawn failed\n\t}';
      const startAgain = `/bin/launchctl kickstart gui/501/${LABEL}`;
      const codesigning = {
        state: 'refused',
        reason: 'OS_REASON_CODESIGNING',
        startAgain,
      } as const;

      for (const [lines, lastStart] of [
        [['\tstate = not running', refusal, nested], codesigning],
        // macOS 27.3, as issue 8819 reports it.
        [
          ['\truns = 5', refusal, '\trun interval = 86400 seconds', '\tjob state = spawn failed'],
          codesigning,
        ],
        [
          ['\tlast exit code = 78: EX_CONFIG', '\tjob state = spawn failed'],
          { state: 'refused', reason: '78: EX_CONFIG', startAgain },
        ],
        // The start after the refusal is running; its predecessor's exit still shows.
        [['\tstate = running', refusal], { state: 'running' }],
        [['\tstate = running', '\tlast exit code = (never exited)'], { state: 'running' }],
        [['\tstate = not running', '\tlast exit code = 0', nested], { state: 'exited', code: 0 }],
        [
          ['\tstate = not running', '\tlast exit code = 3', '\tjob state = exited'],
          { state: 'exited', code: 3 },
        ],
        [['\tlast exit code = 75: EX_TEMPFAIL'], { state: 'exited', code: 75 }],
        // A program launchd starts itself, and may not execute: macOS 27.2 prints only this.
        [['\tlast exit code = 78: EX_CONFIG'], { state: 'refused', reason: expect.any(String) }],
        // `/bin/sh` could not exec the job's command.
        [['\tlast exit code = 126'], { state: 'refused', reason: expect.any(String) }],
        [
          ['\tstate = not running', '\tlast terminating signal = Killed: 9'],
          { state: 'exited', code: null, reason: 'Killed: 9' },
        ],
        [['something launchd does not print today'], undefined],
      ] as const) {
        const status = await inspectNativeSchedule(
          config(),
          darwin(directory, async () => `gui/501/${LABEL} = {\n${lines.join('\n')}\n}\n`)
        );
        expect(status?.registered).toBe(true);
        expect(status?.lastStart).toEqual(lastStart);
      }
    }
  );
});

/**
 * A Homebrew-style install: a versioned file and the stable link that points at it. An
 * upgrade installs the next version, repoints the link and deletes the old version.
 */
async function versionedInstall(): Promise<{
  root: string;
  link: string;
  versioned: string;
  upgrade: () => Promise<void>;
}> {
  const root = await realpath(await scratchDirectory());
  const install = async (version: string): Promise<string> => {
    const directory = join(root, 'Cellar', 'archon', version, 'bin');
    await mkdir(directory, { recursive: true });
    const file = join(directory, 'archon');
    await writeFile(file, `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
    return file;
  };
  const versioned = await install('1.0');
  const link = join(root, 'bin', 'archon');
  await mkdir(dirname(link));
  await symlink(versioned, link);
  return {
    root,
    link,
    versioned,
    upgrade: async () => {
      const next = await install('2.0');
      await rm(link);
      await symlink(next, link);
      await rm(join(root, 'Cellar', 'archon', '1.0'), { recursive: true });
    },
  };
}

describe('an installed job across an upgrade', () => {
  const darwinAt = (directory: string) => ({
    platform: 'darwin' as const,
    uid: 501,
    launchAgentsDirectory: directory,
    runCommand: recorder().runCommand,
  });

  /** Installs a job whose argv is `programArguments`, then inspects it by its target alone. */
  async function installed(programArguments: [string, ...string[]]) {
    const directory = await scratchDirectory();
    const archonHome = await scratchDirectory();
    await installNativeSchedule(config({ archonHome, programArguments }), darwinAt(directory));
    // Inspect with another interval and executable than the installed job's, so status can
    // only report what the installed files hold.
    const now = config({
      archonHome,
      programArguments: ['/now/archon', 'workflow', 'wake'],
      schedule: { intervalSeconds: 999, runAtLoad: false },
    });
    return () => inspectNativeSchedule(now, darwinAt(directory));
  }

  itOnPosixHost(
    'a job installed from the versioned file names the link, which still runs after the upgrade',
    async () => {
      const { link, versioned, upgrade } = await versionedInstall();
      const inspect = await installed([
        ...scheduledCliProgramArguments(versioned),
        'workflow',
        'wake',
      ]);
      expect(await inspect()).toMatchObject({
        intervalSeconds: 37,
        executable: link,
        executableMissing: false,
      });
      await upgrade();
      expect(await inspect()).toMatchObject({ executable: link, executableMissing: false });
      await access(link, constants.X_OK);
    }
  );

  itOnPosixHost(
    'flags a job that names the versioned file once the upgrade deletes it',
    async () => {
      const { versioned, upgrade } = await versionedInstall();
      const inspect = await installed([versioned, 'workflow', 'wake']);

      expect(await inspect()).toMatchObject({
        intervalSeconds: 37,
        executable: versioned,
        executableMissing: false,
      });
      await upgrade();
      expect(await inspect()).toMatchObject({ executable: versioned, executableMissing: true });
    }
  );

  // The CLI booted as cli.ts boots it (its shebang runs `bun --no-env-file`), started by this
  // Bun's resolved path, installs the wake job through its real configuration. However the
  // launch's PATH reads (a service PATH without the link, a cwd .env naming PATH that the boot
  // leaves to the inherited value, a home .env replacing it), the job records the same
  // executable, then the CLI's own entry. On a host whose bun is a Homebrew link, that
  // executable is the link.
  itOnPosixHost.each([
    ['the inherited PATH', {}],
    ['a service PATH', { PATH: '/usr/bin:/bin' }],
    ['a cwd .env naming PATH', { cwdEnv: 'PATH=/elsewhere\n' }],
    ['a home .env replacing PATH', { homeEnv: 'PATH=/usr/bin:/bin\n' }],
  ])(
    'a source install started with %s records the stable bun and its entry script',
    async (_, launch: { PATH?: string; cwdEnv?: string; homeEnv?: string }) => {
      const cwd = await scratchDirectory();
      const archonHome = await scratchDirectory();
      if (launch.cwdEnv) await writeFile(join(cwd, '.env'), launch.cwdEnv);
      if (launch.homeEnv) await writeFile(join(archonHome, '.env'), launch.homeEnv);
      const agents = await scratchDirectory();
      const fixture = resolve(import.meta.dir, 'fixtures', 'install-wake-schedule.ts');
      const child = Bun.spawnSync(
        [await realpath(process.execPath), '--no-env-file', fixture, agents],
        {
          cwd,
          env: { ...process.env, ARCHON_HOME: archonHome, PATH: launch.PATH ?? process.env.PATH },
          stdout: 'pipe',
          stderr: 'pipe',
        }
      );
      expect(child.exitCode, child.stderr.toString()).toBe(0);
      const recorded = readMacosLaunchAgent(await readFile(child.stdout.toString().trim(), 'utf8'));
      expect(recorded?.programArguments).toEqual([
        stableExecutable(process.execPath),
        ...archonCliInvocation().slice(1),
        'workflow',
        'wake',
        '--watch',
        '--json',
      ]);
    }
  );
});

describe('systemd user timer', () => {
  it('renders the environment, argv, output and timing as systemd reads them', () => {
    const units = renderSystemdUnits(
      scheduledJob(
        config({
          programArguments: ['/opt/archon/bin/archon', 'fire', 'a "quoted" $HOME 100% \\x'],
          workingDirectory: '/srv/50% work',
          path: '/home/me/bin:/usr/bin',
          schedule: { intervalSeconds: 300, runAtLoad: true },
        }),
        'linux'
      )
    );
    expect(units.service).toContain('Type=oneshot');
    expect(units.service).toContain('KillMode=process');
    expect(units.service).toContain('WorkingDirectory=/srv/50%% work');
    expect(units.service).toContain('Environment="ARCHON_HOME=/Users/example/.archon"');
    expect(units.service).toContain('Environment="PATH=/home/me/bin:/usr/bin"');
    expect(units.service).toContain(
      'ExecStart="/opt/archon/bin/archon" "fire" "a \\"quoted\\" $$HOME 100%% \\\\x"'
    );
    expect(units.service).toContain(
      `StandardOutput=append:/Users/example/.archon/schedules/${LABEL}.log`
    );
    expect(units.timer).toContain('OnActiveSec=1s');
    expect(units.timer).toContain('OnUnitActiveSec=300s');
    expect(units.timer).toContain('AccuracySec=1s');

    const later = renderSystemdUnits(scheduledJob(config({ output: 'discard' }), 'linux'));
    expect(later.timer).toContain('OnActiveSec=37s');
    expect(later.service).toContain('StandardOutput=null');
    expect(() =>
      renderSystemdUnits(scheduledJob(config({ programArguments: ['/bin/a', 'x\ny'] }), 'linux'))
    ).toThrow('line break');
  });

  it.skipIf(process.platform !== 'linux' || !Bun.which('systemd-analyze'))(
    'writes units systemd-analyze accepts',
    async () => {
      const directory = await scratchDirectory();
      const units = renderSystemdUnits(
        scheduledJob(
          config({
            programArguments: [process.execPath, '--version'],
            workingDirectory: directory,
            archonHome: directory,
          }),
          'linux'
        )
      );
      await writeFile(join(directory, `${LABEL}.service`), units.service);
      await writeFile(join(directory, `${LABEL}.timer`), units.timer);
      await execFileAsync('systemd-analyze', [
        'verify',
        '--user',
        join(directory, `${LABEL}.service`),
        join(directory, `${LABEL}.timer`),
      ]);
    }
  );

  itOnPosixHost('installs, reports and removes exactly the two owned units', async () => {
    const units = await scratchDirectory();
    const archonHome = await scratchDirectory();
    // The job's executable is a file this test owns, so whether it exists is the test's.
    const executable = join(archonHome, 'archon');
    await writeFile(executable, '#!/bin/sh\n', { mode: 0o755 });
    const job = config({ archonHome, programArguments: [executable, 'trigger', 'fire'] });
    const inactive = { value: false };
    const { commands, runCommand } = recorder(
      command => command[2] === 'is-active' && inactive.value
    );
    const linux = { platform: 'linux' as const, systemdUserDirectory: units, runCommand };
    const timer = join(units, `${LABEL}.timer`);
    const service = join(units, `${LABEL}.service`);
    const log = join(archonHome, 'schedules', `${LABEL}.log`);

    expect(await installNativeSchedule(job, linux)).toEqual({ path: timer, log });
    expect(commands).toEqual([
      ['systemctl', '--user', 'show-environment'],
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', '--now', `${LABEL}.timer`],
    ]);
    const rendered = renderSystemdUnits(scheduledJob(job, 'linux'));
    expect(await readFile(timer, 'utf8')).toBe(rendered.timer);
    expect(await readFile(service, 'utf8')).toBe(rendered.service);

    commands.length = 0;
    await installNativeSchedule(job, linux);
    expect(commands.map(command => command[2])).toEqual(['show-environment', 'is-active', 'show']);

    expect(await inspectNativeSchedule(job, linux)).toEqual({
      path: timer,
      registered: true,
      log,
      lastRunAt: null,
      intervalSeconds: 37,
      executable,
      executableMissing: false,
    });
    await writeFile(log, 'ran\n');
    const ranAt = new Date('2026-11-18T08:00:00.000Z');
    await utimes(log, ranAt, ranAt);
    inactive.value = true;
    await rm(executable);
    expect(await inspectNativeSchedule(job, linux)).toMatchObject({
      registered: false,
      lastRunAt: ranAt.toISOString(),
      executableMissing: true,
    });

    commands.length = 0;
    expect(await removeNativeSchedule(job, linux)).toBe(true);
    expect(commands).toEqual([
      ['systemctl', '--user', 'disable', '--now', `${LABEL}.timer`],
      ['systemctl', '--user', 'daemon-reload'],
    ]);
    expect(await readdir(units)).toEqual([]);
    expect(await readFile(log, 'utf8')).toBe('ran\n');
    expect(await removeNativeSchedule(job, linux)).toBe(false);
    expect(await inspectNativeSchedule(job, linux)).toBeUndefined();
  });

  itOnPosixHost(
    'answers with the command to schedule by hand when no user manager is reachable',
    async () => {
      const units = await scratchDirectory();
      const { commands, runCommand } = recorder(() => true);
      const job = config({ programArguments: ['/opt/archon', "it's"], archonHome: units });
      const failure = await installNativeSchedule(job, {
        platform: 'linux',
        systemdUserDirectory: units,
        runCommand,
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(NativeScheduleUnsupportedError);
      expect((failure as Error).message).toContain('systemctl --user is not reachable');
      expect((failure as Error).message).toContain(
        `cd '/Users/example/Project <one>' && ARCHON_HOME=${shellWord(units, 'linux')} PATH=/Users/example/.bun/bin:/opt/homebrew/bin:/usr/bin:/bin /opt/archon 'it'\\''s'`
      );
      expect(commands).toHaveLength(1);
      expect(await readdir(units)).toEqual([]);
    }
  );

  itOnPosixHost('reports the last start as systemctl shows it', async () => {
    const systemdUserDirectory = await scratchDirectory();
    await writeFile(join(systemdUserDirectory, `${LABEL}.timer`), 'installed');
    const show = (active: string, result: string, code: number, status: number, ended = '77') =>
      `Result=${result}\nExecMainExitTimestampMonotonic=${ended}\nExecMainCode=${String(code)}\nExecMainStatus=${String(status)}\nActiveState=${active}\n`;
    for (const [shown, lastStart] of [
      [show('activating', 'success', 0, 0, '0'), { state: 'running' }],
      [show('inactive', 'success', 0, 0, '0'), undefined],
      [show('inactive', 'success', 1, 0), { state: 'exited', code: 0 }],
      [show('failed', 'exit-code', 1, 75), { state: 'exited', code: 75 }],
      // 203 is systemd's own: it could not exec the command.
      [show('failed', 'exit-code', 1, 203), { state: 'refused', reason: expect.any(String) }],
      [show('failed', 'resources', 0, 0, '0'), { state: 'refused', reason: expect.any(String) }],
      [
        show('failed', 'signal', 2, 9),
        { state: 'exited', code: null, reason: expect.stringContaining('9') },
      ],
      ['', undefined],
    ] as const) {
      const status = await inspectNativeSchedule(config(), {
        platform: 'linux',
        systemdUserDirectory,
        runCommand: async (_, args) => (args.includes('show') ? shown : ''),
      });
      expect(status?.registered).toBe(true);
      expect(status?.lastStart).toEqual(lastStart);
    }
  });
});

describe('Task Scheduler', () => {
  const launcher = ['C:\\Program Files\\archon\\archon.exe'] as const;
  const windowsJob = (overrides: Partial<NativeScheduleConfig> = {}) =>
    config({
      programArguments: [
        'C:\\Program Files\\archon\\archon.exe',
        'trigger',
        'fire',
        '--config',
        'C:\\packs\\a&b 100%.json',
        'C:\\trailing\\',
      ],
      workingDirectory: 'C:\\Users\\me\\Project (one)',
      path: 'C:\\Users\\me\\.bun\\bin;C:\\Windows\\System32',
      schedule: { intervalSeconds: 300, runAtLoad: true },
      ...overrides,
    });

  it('renders a wrapper that sets exactly ARCHON_HOME and PATH and appends to the log', () => {
    const wrapper = renderTaskWrapper(
      scheduledJob(windowsJob({ archonHome: 'C:\\home' }), 'win32')
    );
    const lines = wrapper.split('\r\n');
    expect(lines.filter(line => line.startsWith('set '))).toEqual([
      'set "ARCHON_HOME=C:\\home"',
      'set "PATH=C:\\Users\\me\\.bun\\bin;C:\\Windows\\System32"',
    ]);
    expect(wrapper).toContain(
      '(cd /d "C:\\Users\\me\\Project (one)" && "C:\\Program Files\\archon\\archon.exe" "trigger" "fire" "--config" "C:\\packs\\a&b 100%%.json" "C:\\trailing\\\\")'
    );
    expect(wrapper).toContain(`>> "C:\\home\\schedules\\${LABEL}.log" 2>&1`);
    expect(() =>
      renderTaskWrapper(scheduledJob(windowsJob({ path: 'C:\\"bin' }), 'win32'))
    ).toThrow('double quote');
  });

  it('renders a task that repeats in whole minutes, never overlaps and runs on battery', () => {
    const job = scheduledJob(windowsJob({ archonHome: 'C:\\home' }), 'win32');
    const xml = renderTaskDefinition(job, 'DOMAIN\\me', launcher);
    expect(xml).toContain('<Interval>PT5M</Interval>');
    expect(xml).toContain('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>');
    expect(xml).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>');
    expect(xml).toContain('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>');
    expect(xml).toContain('<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>');
    expect(xml).toContain('<LogonTrigger><UserId>DOMAIN\\me</UserId>');
    expect(xml).toContain('<LogonType>InteractiveToken</LogonType>');
    // The wrapper runs through the launcher, whose own console has no window.
    expect(xml).toContain('<Command>%SystemRoot%\\System32\\conhost.exe</Command>');
    expect(xml).toContain(
      `<Arguments>--headless &quot;C:\\Program Files\\archon\\archon.exe&quot; &quot;--internal-schedule-launch&quot; &quot;C:\\home${join('/schedules', `${LABEL}.cmd`)}&quot;</Arguments>`
    );
    expect(
      renderTaskDefinition(
        scheduledJob(windowsJob({ schedule: { intervalSeconds: 60, runAtLoad: false } }), 'win32'),
        'me',
        launcher
      )
    ).not.toContain('LogonTrigger');

    for (const intervalSeconds of [37, 90, 32 * 86400]) {
      expect(() =>
        renderTaskDefinition(
          scheduledJob(windowsJob({ schedule: { intervalSeconds, runAtLoad: false } }), 'win32'),
          'me',
          launcher
        )
      ).toThrow(`${String(intervalSeconds)} seconds`);
    }
    expect(() =>
      renderTaskDefinition(
        scheduledJob(windowsJob({ archonHome: 'C:\\%TEMP%' }), 'win32'),
        'me',
        launcher
      )
    ).toThrow('%');
    // Task Scheduler expands %NAME% in the launcher's path too, and cmd cannot quote a `"`.
    const otherJob = scheduledJob(windowsJob(), 'win32');
    expect(() => renderTaskDefinition(otherJob, 'me', ['C:\\%USERNAME%\\archon.exe'])).toThrow('%');
    expect(() => renderTaskDefinition(otherJob, 'me', ['C:\\a"b\\archon.exe'])).toThrow(
      'double quote'
    );
  });

  it('installs, reports and removes the task and its two files, keeping the log', async () => {
    const archonHome = await scratchDirectory();
    const job = windowsJob({ archonHome });
    const { commands, runCommand } = recorder();
    const win32 = {
      platform: 'win32' as const,
      windowsUserId: 'me',
      windowsLauncher: launcher,
      runCommand,
    };
    const schedules = join(archonHome, 'schedules');
    const xml = join(schedules, `${LABEL}.xml`);
    const task = `\\Archon\\${LABEL}`;

    expect((await installNativeSchedule(job, win32)).path).toBe(xml);
    expect(commands).toEqual([
      ['schtasks.exe', '/Create', '/TN', task, '/XML', xml, '/F'],
      ['schtasks.exe', '/Run', '/TN', task],
    ]);
    const definition = await readFile(xml);
    expect([...definition.subarray(0, 2)]).toEqual([0xff, 0xfe]);
    expect(definition.subarray(2).toString('utf16le')).toBe(
      renderTaskDefinition(scheduledJob(job, 'win32'), 'me', launcher)
    );
    expect(await readFile(join(schedules, `${LABEL}.cmd`), 'utf8')).toBe(
      renderTaskWrapper(scheduledJob(job, 'win32'))
    );
    expect(await inspectNativeSchedule(job, win32)).toMatchObject({ path: xml, registered: true });

    await writeFile(join(schedules, `${LABEL}.log`), 'ran\n');
    const startRecord = scheduleStartRecordPath(join(schedules, `${LABEL}.cmd`));
    const at = (seconds: number) => `2026-12-11T03:00:${String(seconds).padStart(2, '0')}.000Z`;
    const ended = { startedAt: at(10), pid: 1, endedAt: at(20) };
    // What Task Scheduler prints of the task's last run, beside what the launcher recorded.
    for (const [printed, record, lastStart] of [
      // Never run.
      ['1999-11-29T15:00:00.0000000Z 3 267011', undefined, undefined],
      [`${at(10)} 4 267009`, { startedAt: at(10), pid: 1 }, { state: 'running' }],
      [`${at(10)} 3 0`, { ...ended, exitCode: 3 }, { state: 'exited', code: 3 }],
      [
        `${at(10)} 3 0`,
        { ...ended, error: 'no desktop' },
        { state: 'refused', reason: 'no desktop' },
      ],
      [`${at(10)} 3 0`, { startedAt: at(10), pid: 1 }, { state: 'exited', code: null }],
      // A tick ignored while the job ran is no run of its own.
      [`${at(15)} 3 0`, { ...ended, exitCode: 0 }, { state: 'exited', code: 0 }],
      // Started after the recorded run was over: the launcher never ran.
      [`${at(21)} 3 0`, { ...ended, exitCode: 0 }, { state: 'refused', at: at(21) }],
      [`${at(21)} 3 0`, { startedAt: at(10), pid: 1 }, { state: 'refused', at: at(21) }],
      // A task that an earlier release's launcher started, which recorded nothing.
      [`${at(21)} 3 0`, undefined, { state: 'unrecorded', at: at(21) }],
      ['', { ...ended, exitCode: 0 }, { state: 'unrecorded' }],
    ] as const) {
      await rm(startRecord, { force: true });
      if (record !== undefined) await writeFile(startRecord, JSON.stringify(record));
      const status = await inspectNativeSchedule(job, {
        ...win32,
        runCommand: async executable => (executable === 'powershell.exe' ? printed : ''),
      });
      if (lastStart === undefined) expect(status?.lastStart).toBeUndefined();
      else expect(status?.lastStart).toMatchObject(lastStart);
    }
    const endAfterRemoval = recordScheduleStart(startRecord);

    commands.length = 0;
    expect(await removeNativeSchedule(job, win32)).toBe(true);
    endAfterRemoval({ exitCode: 0 });
    expect(commands).toEqual([
      ['schtasks.exe', '/Query', '/TN', task],
      ['schtasks.exe', '/Delete', '/TN', task, '/F'],
    ]);
    expect(await readdir(schedules)).toEqual([`${LABEL}.log`]);
  });

  it('removes the files of a task the scheduler no longer has', async () => {
    const archonHome = await scratchDirectory();
    const job = windowsJob({ archonHome });
    await installNativeSchedule(job, {
      platform: 'win32',
      windowsUserId: 'me',
      runCommand: recorder().runCommand,
    });
    // A task that is gone fails both /Query and /Delete.
    const { commands, runCommand } = recorder(command =>
      ['/Query', '/Delete'].includes(command[1])
    );

    expect(
      await removeNativeSchedule(job, { platform: 'win32', windowsUserId: 'me', runCommand })
    ).toBe(true);
    expect(commands.map(command => command[1])).toEqual(['/Query']);
    expect(await readdir(join(archonHome, 'schedules'))).toEqual([]);
  });

  it('deletes the task and its files when the first run cannot start', async () => {
    const archonHome = await scratchDirectory();
    const { commands, runCommand } = recorder(command => command[1] === '/Run');
    await expect(
      installNativeSchedule(windowsJob({ archonHome }), {
        platform: 'win32',
        windowsUserId: 'me',
        runCommand,
      })
    ).rejects.toThrow('/Run');
    expect(commands.map(command => command[1])).toEqual(['/Create', '/Run', '/Delete']);
    expect(await readdir(join(archonHome, 'schedules'))).toEqual([]);
  });

  it('refuses an interval Task Scheduler cannot repeat before touching the host', async () => {
    const archonHome = await scratchDirectory();
    const { commands, runCommand } = recorder();
    await expect(
      installNativeSchedule(
        windowsJob({ archonHome, schedule: { intervalSeconds: 90, runAtLoad: false } }),
        { platform: 'win32', windowsUserId: 'me', runCommand }
      )
    ).rejects.toThrow('whole number of minutes');
    expect(commands).toEqual([]);
    expect(await readdir(archonHome)).toEqual([]);
  });
});

// Check reads a job's command back from the file install rendered, so each reader must
// return exactly what its renderer was given, including the characters it escapes.
describe('reading installed jobs back', () => {
  const posixConfig = `/tmp/a&b <c> "q" 'x' 100% $HOME\\.json`;

  itOnPosixHost.each([
    [
      'launchd',
      (directory: string) => ({
        platform: 'darwin' as const,
        uid: 501,
        launchAgentsDirectory: directory,
      }),
    ],
    [
      'systemd',
      (directory: string) => ({ platform: 'linux' as const, systemdUserDirectory: directory }),
    ],
  ] as const)(
    '%s returns the argv and ARCHON_HOME it wrote, and only for that home',
    async (_, options) => {
      const root = await scratchDirectory();
      const archonHome = join(root, 'home 100% $x');
      const scheduler = { ...options(join(root, 'jobs')), runCommand: recorder().runCommand };
      const programArguments = [
        '/opt/archon/bin/archon',
        'trigger',
        'fire',
        '--config',
        posixConfig,
      ] as const;
      await installNativeSchedule(config({ archonHome, programArguments }), scheduler);
      await installNativeSchedule(
        config({ id: 'other-home', archonHome: join(root, 'other') }),
        scheduler
      );

      expect(await listNativeSchedules(archonHome, scheduler)).toEqual([
        expect.objectContaining({ label: LABEL, archonHome, programArguments }),
      ]);
      expect(await installedScheduleInterval({ id: 'source-refresh', archonHome }, scheduler)).toBe(
        37
      );
      // A job an older version recorded under another spelling of the home is still listed.
      expect(await listNativeSchedules(`${archonHome}/`, scheduler)).toEqual([
        expect.objectContaining({ label: LABEL }),
      ]);
    }
  );

  it('Task Scheduler returns the argv and ARCHON_HOME it wrote', async () => {
    const archonHome = await scratchDirectory();
    const programArguments = [
      'C:\\Program Files\\archon\\archon.exe',
      'trigger',
      'fire',
      '--config',
      'C:\\packs\\a&b <c> 100% $x.json',
      'C:\\trailing\\',
    ] as const;
    const win32 = {
      platform: 'win32' as const,
      windowsUserId: 'me',
      runCommand: recorder().runCommand,
    };
    await installNativeSchedule(
      config({
        archonHome,
        programArguments,
        workingDirectory: 'C:\\Users\\me\\Project (one)',
        path: 'C:\\Windows\\System32',
        schedule: { intervalSeconds: 300, runAtLoad: false },
      }),
      win32
    );

    expect(await listNativeSchedules(archonHome, win32)).toEqual([
      expect.objectContaining({
        label: LABEL,
        archonHome,
        programArguments: [...programArguments],
      }),
    ]);
    expect(await installedScheduleInterval({ id: 'source-refresh', archonHome }, win32)).toBe(300);
  });

  /** Installs a keyed job and reads back its key and PATH; another definition gets another key. */
  async function keyedRoundTrip(
    archonHome: string,
    scheduler: Parameters<typeof installNativeSchedule>[1],
    keyed: (intervalSeconds: number) => Parameters<typeof installNativeSchedule>[0]
  ): Promise<void> {
    const target = { id: 'source-refresh', archonHome };
    const { key } = scheduledJob(keyed(300), scheduler?.platform);
    expect(key).toStartWith(`${LABEL}:`);
    await installNativeSchedule(keyed(300), scheduler);
    // Identical definitions render identical files: installing again changes nothing.
    await installNativeSchedule(keyed(300), scheduler);
    expect(await installedScheduleKey(target, scheduler)).toBe(key);
    expect(await listNativeSchedules(archonHome, scheduler)).toEqual([
      expect.objectContaining({ key, path: keyed(300).path }),
    ]);
    await replaceNativeSchedule(target, keyed(600), scheduler);
    const replaced = await installedScheduleKey(target, scheduler);
    expect(replaced).toBe(scheduledJob(keyed(600), scheduler?.platform).key);
    expect(replaced).not.toBe(key);
  }

  itOnPosixHost.each([
    [
      'launchd',
      (directory: string) => ({
        platform: 'darwin' as const,
        uid: 501,
        launchAgentsDirectory: directory,
      }),
    ],
    [
      'systemd',
      (directory: string) => ({ platform: 'linux' as const, systemdUserDirectory: directory }),
    ],
  ] as const)(
    "%s renders a keyed job's launch key into its environment and reads it back with its PATH",
    async (_, options) => {
      const root = await scratchDirectory();
      const archonHome = join(root, 'home');
      const scheduler = { ...options(join(root, 'jobs')), runCommand: recorder().runCommand };
      await keyedRoundTrip(archonHome, scheduler, intervalSeconds =>
        config({ archonHome, keyed: true, schedule: { intervalSeconds, runAtLoad: false } })
      );
      // An unkeyed job carries none.
      expect(scheduledJob(config()).key).toBeUndefined();
      expect(renderMacosLaunchAgent(scheduledJob(config()))).not.toContain(SCHEDULE_KEY_ENV);
      expect(renderSystemdUnits(scheduledJob(config())).service).not.toContain(SCHEDULE_KEY_ENV);
    }
  );

  it("Task Scheduler renders a keyed job's launch key into its wrapper and reads it back", async () => {
    const archonHome = await scratchDirectory();
    const win32 = {
      platform: 'win32' as const,
      windowsUserId: 'me',
      runCommand: recorder().runCommand,
    };
    await keyedRoundTrip(archonHome, win32, intervalSeconds =>
      config({
        archonHome,
        keyed: true,
        programArguments: ['C:\\archon\\archon.exe', 'workflow', 'wake', '--watch'],
        workingDirectory: 'C:\\Users\\me',
        path: 'C:\\Windows\\System32',
        schedule: { intervalSeconds, runAtLoad: false },
      })
    );
    expect(renderTaskWrapper(scheduledJob(config(), 'win32'))).not.toContain(SCHEDULE_KEY_ENV);
  });

  itOnPosixHost(
    'replace puts the old job back when the scheduler fails after removing it',
    async () => {
      const root = await scratchDirectory();
      const archonHome = join(root, 'home');
      const healthy = {
        platform: 'linux' as const,
        systemdUserDirectory: join(root, 'units'),
        runCommand: recorder().runCommand,
      };
      const every = (intervalSeconds: number) =>
        config({ archonHome, schedule: { intervalSeconds, runAtLoad: false } });
      await installNativeSchedule(every(600), healthy);
      const reloadFails = recorder(command => command.includes('daemon-reload'));

      await expect(
        replaceNativeSchedule({ id: 'source-refresh', archonHome }, every(900), {
          ...healthy,
          runCommand: reloadFails.runCommand,
        })
      ).rejects.toThrow('running the same command again replaces it');
      expect(reloadFails.commands.some(command => command.includes('disable'))).toBe(true);
      expect(await listNativeSchedules(archonHome, healthy)).toEqual([
        expect.objectContaining({ label: LABEL }),
      ]);
      expect(await installedScheduleInterval({ id: 'source-refresh', archonHome }, healthy)).toBe(
        600
      );
    }
  );

  itOnPosixHost('keeps a job file it cannot read, as unreadable', async () => {
    const directory = await scratchDirectory();
    await writeFile(join(directory, `${LABEL}.plist`), '<plist/>');
    expect(
      await listNativeSchedules('/home', {
        platform: 'darwin',
        uid: 501,
        launchAgentsDirectory: directory,
      })
    ).toEqual([expect.objectContaining({ label: LABEL, unreadable: expect.any(String) })]);
  });
});

describe('a host with no supported scheduler', () => {
  it('prints the command to schedule by hand on install, and a plain answer otherwise', async () => {
    const failure = await installNativeSchedule(config(), { platform: 'freebsd' }).catch(
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(NativeScheduleUnsupportedError);
    expect((failure as Error).message).toContain('every 37 seconds');
    expect((failure as Error).message).toContain(
      "/opt/archon/bin/archon trigger fire --config '/tmp/a&b.json'"
    );
    await expect(inspectNativeSchedule(config(), { platform: 'freebsd' })).rejects.toBeInstanceOf(
      NativeScheduleUnsupportedError
    );
    await expect(removeNativeSchedule(config(), { platform: 'freebsd' })).rejects.toBeInstanceOf(
      NativeScheduleUnsupportedError
    );
  });
});

describe('workflow wake native schedule', () => {
  it('on Windows, a wake job whose watcher ended to restart and could not is failed', async () => {
    const { readWakeJob, wakeLastRun, workflowWakeScheduleConfig } = await import(
      '../commands/wake-schedule'
    );
    const job = { ...workflowWakeScheduleConfig(60), archonHome: await scratchDirectory() };
    const win32 = { platform: 'win32' as const, windowsUserId: 'me' };
    await installNativeSchedule(job, { ...win32, runCommand: async () => '' });
    const wrapper = join(job.archonHome, 'schedules', `${scheduleLabel(job.id)}.cmd`);
    const passedAt = '2026-12-20T00:00:00.000Z';
    await writeWakeLastPass(wakeLastPassPath(job), {
      at: passedAt,
      pid: Bun.spawnSync([process.execPath, '--version']).pid,
      host: hostname(),
      ok: true,
      parts: {},
      key: scheduledJob(job).key,
    });
    await writeFile(
      scheduleStartRecordPath(wrapper),
      // 75: the watcher ended so that the next one runs on the updated Archon.
      JSON.stringify({
        startedAt: passedAt,
        pid: 1,
        endedAt: '2026-12-20T00:00:05.000Z',
        exitCode: 75,
      })
    );
    const outcome = async (startedAt: string) => {
      const read = await readWakeJob(job, {
        ...win32,
        runCommand: async executable => (executable === 'powershell.exe' ? `${startedAt} 3 0` : ''),
      });
      if (!read.installed) throw new Error('the job should be installed');
      return wakeLastRun(read).lastRun;
    };
    expect(await outcome(passedAt)).toEqual({ outcome: 'succeeded', at: passedAt });
    expect(await outcome('2027-01-02T00:00:00.000Z')).toMatchObject({
      outcome: 'failed',
      at: '2027-01-02T00:00:00.000Z',
    });
  });

  itOnPosixHost(
    'leaves a refused start out of the health `archon update` refuses over',
    async () => {
      const { describeWakeJobHealth, readWakeJob, workflowWakeScheduleConfig } = await import(
        '../commands/wake-schedule'
      );
      const job = { ...workflowWakeScheduleConfig(5), archonHome: await scratchDirectory() };
      const runtime = {
        platform: 'darwin' as const,
        uid: 501,
        launchAgentsDirectory: await scratchDirectory(),
        runCommand: async () => '\tlast exit reason = OS_REASON_CODESIGNING\n',
      };
      await installNativeSchedule(job, runtime);
      const status = await inspectNativeSchedule(job, runtime);
      if (status?.lastStart?.state !== 'refused')
        throw new Error('the scheduler should report a refused start');
      expect(describeWakeJobHealth(status, () => '')).toBeUndefined();
      expect(await readWakeJob(job, runtime)).toMatchObject({ lastStart: status.lastStart });
    }
  );

  itOnPosixHost(
    'installs the generated wake argv, preserves configuration and removes only that job',
    async () => {
      const { workflowWakeScheduleConfig } = await import('../commands/wake-schedule');
      const generated = workflowWakeScheduleConfig(5);
      const originalId = generated.id;
      expect(workflowWakeScheduleConfig(10).id).toBe(originalId);
      // A second install on the machine gets its own job.
      const home = process.env.ARCHON_HOME;
      process.env.ARCHON_HOME = await scratchDirectory();
      try {
        expect(workflowWakeScheduleConfig(5).id).not.toBe(originalId);
      } finally {
        if (home === undefined) delete process.env.ARCHON_HOME;
        else process.env.ARCHON_HOME = home;
      }
      expect(generated.programArguments.slice(-4)).toEqual([
        'workflow',
        'wake',
        '--watch',
        '--json',
      ]);
      // The executable by the link that outlives an upgrade, when there is one.
      expect(generated.programArguments[0]).toBe(stableExecutable());
      const [, ...entry] = archonCliInvocation();
      expect(generated.programArguments.slice(1, -4)).toEqual(entry);
      expect(generated.workingDirectory).toBe(archonHomeIdentity(generated.archonHome));
      expect(generated.path).toBe(process.env.PATH ?? '');
      expect(generated.output).toBe('discard');
      const directory = await scratchDirectory();
      const { commands, runCommand } = recorder();
      const runtime = {
        platform: 'darwin' as const,
        uid: 501,
        launchAgentsDirectory: directory,
        runCommand,
      };
      const installed = await installNativeSchedule(generated, runtime);
      const definition = await readFile(installed.path, 'utf8');
      expect(definition).toContain('<string>wake</string>');
      // An earlier release's `archon update` reads this definition and knows no launcher.
      expect(definition).not.toContain('<string>/bin/sh</string>');
      expect(await installNativeSchedule(generated, runtime)).toEqual(installed);
      expect(commands[1]).toEqual([
        '/bin/launchctl',
        'print',
        `gui/501/com.archon.trigger.${originalId}`,
      ]);
      // Only the interval changed: the refusal names it, and blames neither PATH nor ARCHON_HOME.
      const refusal = await installNativeSchedule(workflowWakeScheduleConfig(10), runtime).then(
        () => '',
        (error: unknown) => (error as Error).message
      );
      expect(refusal).toMatch(
        /different configuration.*It differs in interval \(installed: \d+s; this install: 10s\)\..*archon workflow wake schedule remove.*install it again/
      );
      expect(refusal).not.toContain('PATH');
      expect(refusal).not.toContain('ARCHON_HOME');
      expect(await removeNativeSchedule(generated, runtime)).toBe(true);
      expect(commands.at(-1)).toEqual(['/bin/launchctl', 'bootout', 'gui/501', installed.path]);
      expect(await removeNativeSchedule(generated, runtime)).toBe(false);
    }
  );

  it('installs on Windows as a one-minute task whose watcher writes nowhere, and removes only it', async () => {
    const { defaultWakeIntervalSeconds, workflowWakeScheduleConfig } = await import(
      '../commands/wake-schedule'
    );
    const job = {
      ...workflowWakeScheduleConfig(defaultWakeIntervalSeconds('win32')),
      archonHome: await scratchDirectory(),
    };
    const { commands, runCommand } = recorder();
    const win32 = {
      platform: 'win32' as const,
      windowsUserId: 'me',
      windowsLauncher: ['C:\\Program Files\\archon\\archon.exe'] as const,
      runCommand,
    };
    const label = `com.archon.trigger.${job.id}`;
    const task = `\\Archon\\${label}`;
    const schedules = join(job.archonHome, 'schedules');

    const { path } = await installNativeSchedule(job, win32);
    expect(path).toBe(join(schedules, `${label}.xml`));
    expect(commands).toEqual([
      ['schtasks.exe', '/Create', '/TN', task, '/XML', path, '/F'],
      ['schtasks.exe', '/Run', '/TN', task],
    ]);
    const definition = (await readFile(path)).subarray(2).toString('utf16le');
    expect(definition).toContain('<Interval>PT1M</Interval>');
    expect(definition).toContain('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>');
    expect(await readFile(join(schedules, `${label}.cmd`), 'utf8')).toContain(
      '"workflow" "wake" "--watch" "--json") >nul 2>&1'
    );
    expect(await inspectNativeSchedule(job, win32)).toMatchObject({ path, registered: true });

    commands.length = 0;
    expect(await removeNativeSchedule(job, win32)).toBe(true);
    expect(commands).toEqual([
      ['schtasks.exe', '/Query', '/TN', task],
      ['schtasks.exe', '/Delete', '/TN', task, '/F'],
    ]);
    expect(await readdir(schedules)).toEqual([]);
  });
});

describe('isolation cleanup native schedule', () => {
  itOnPosixHost(
    'runs the merged cleanup from the Archon home, logged, every six hours from load',
    async () => {
      const { isolationCleanupScheduleConfig } = await import('../commands/isolation-schedule');
      const archonHome = await scratchDirectory();
      const generated = isolationCleanupScheduleConfig(undefined, {
        ARCHON_HOME: archonHome,
        PATH: '/usr/bin',
      });
      expect(isolationCleanupScheduleConfig(60, { ARCHON_HOME: archonHome }).id).toBe(generated.id);
      expect(generated.programArguments.slice(-4)).toEqual([
        'isolation',
        'cleanup',
        'schedule',
        'run',
      ]);
      expect(generated.workingDirectory).toBe(archonHomeIdentity(generated.archonHome));
      expect(generated.schedule).toEqual({ intervalSeconds: 21600, runAtLoad: true });
      expect(generated.output).toBe('log');
    }
  );

  itOnPosixHost('names one job per home under any spelling of it', async () => {
    const { isolationCleanupScheduleConfig } = await import('../commands/isolation-schedule');
    const root = await realpath(await scratchDirectory());
    const archonHome = join(root, 'home');
    const alias = join(root, 'home-link');
    await mkdir(archonHome);
    await symlink(archonHome, alias);
    const generatedEvery = (interval: number, ARCHON_HOME: string) =>
      isolationCleanupScheduleConfig(interval, { ARCHON_HOME, PATH: '/usr/bin' });
    const generated = (ARCHON_HOME: string) => generatedEvery(3600, ARCHON_HOME);
    const { id } = generated(archonHome);
    expect([`${archonHome}/`, alias].map(spelling => generated(spelling).id)).toEqual([id, id]);
    expect(generated(join(root, 'other')).id).not.toBe(id);

    const units = join(root, 'units');
    const runtime = {
      platform: 'linux' as const,
      systemdUserDirectory: units,
      runCommand: recorder().runCommand,
    };
    const installed = await installNativeSchedule(generated(alias), runtime);
    // The job records the ARCHON_HOME it is given, not the home's real path: a symlink stays.
    expect(await readFile(join(units, `${scheduleLabel(id)}.service`), 'utf8')).toContain(
      `Environment="ARCHON_HOME=${alias}"`
    );
    const files = await readdir(units);
    // So the symlink's target is a different job: refused, naming the installed home and the
    // commands that replace it, and never a second job.
    // Another interval as well: the timer file differs before the service that records the
    // home, and the refusal still names the installed home.
    const refusal = await installNativeSchedule(generatedEvery(7200, archonHome), runtime).then(
      () => '',
      (error: unknown) => (error as Error).message
    );
    expect(refusal).toContain(`ARCHON_HOME (installed: ${alias}; this install: ${archonHome})`);
    expect([...refusal.matchAll(/\(`([^`]+)`\)/g)].map(match => match[1])).toEqual([
      'archon isolation cleanup schedule remove',
      'archon isolation cleanup schedule install --interval 7200',
    ]);
    expect(await readdir(units)).toEqual(files);
    expect(await inspectNativeSchedule(generated(archonHome), runtime)).toMatchObject({
      path: installed.path,
    });
    expect(await removeNativeSchedule(generated(`${archonHome}/`), runtime)).toBe(true);
    expect(await readdir(units)).toEqual([]);
  });
});

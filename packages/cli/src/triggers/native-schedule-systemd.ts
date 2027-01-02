/** Linux: a systemd user timer and the oneshot service it starts. */
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import {
  installedLabels,
  readInstalled,
  type InstalledJob,
  type LastStart,
  type NativeScheduleOptions,
  type RunCommand,
  type ScheduleBackend,
  type ScheduledJob,
  SCHEDULE_KEY_ENV,
  scheduledJobEnvironment,
} from './native-schedule';

const SYSTEMCTL = 'systemctl';

/** Every unit-file value: `%` starts a specifier, and a line break would end the setting. */
function unitValue(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error('A systemd schedule value must not contain a line break or NUL character');
  }
  return value.replaceAll('%', '%%');
}

function quoted(value: string): string {
  return `"${unitValue(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

export function renderSystemdUnits(job: ScheduledJob): { service: string; timer: string } {
  // ExecStart expands $NAME; `$$` is a literal dollar sign.
  const execStart = job.programArguments.map(arg => quoted(arg).replaceAll('$', '$$$$')).join(' ');
  const output = job.output === 'log' ? `append:${unitValue(job.log)}` : 'null';
  const interval = `${String(job.schedule.intervalSeconds)}s`;
  const description = `Description=Archon schedule ${job.label}`;
  const environment = Object.entries(scheduledJobEnvironment(job))
    .map(([name, value]) => `Environment=${quoted(`${name}=${value}`)}`)
    .join('\n');
  return {
    service: `[Unit]
${description}

[Service]
Type=oneshot
# trigger fire hands its run to a detached child; the default control-group kill would end it when fire exits.
KillMode=process
WorkingDirectory=${unitValue(job.workingDirectory)}
${environment}
ExecStart=${execStart}
StandardOutput=${output}
StandardError=${output}
`,
    // OnActiveSec is what fires the first run: OnUnitActiveSec counts from a run that has
    // not happened yet. AccuracySec=1s keeps the default one-minute slack off short intervals.
    timer: `[Unit]
${description}

[Timer]
OnActiveSec=${job.schedule.runAtLoad ? '1s' : interval}
OnUnitActiveSec=${interval}
AccuracySec=1s

[Install]
WantedBy=timers.target
`,
  };
}

/** The values of a line's `quoted` words: `\\`, `\"` and `%%` reversed, then `$$` when it is ExecStart. */
function quotedWords(line: string, dollarsDoubled: boolean): string[] {
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(match =>
    (dollarsDoubled ? match[1].replaceAll('$$', '$') : match[1])
      .replace(/\\(.)/g, (_, escaped: string) => escaped)
      .replaceAll('%%', '%')
  );
}

/** The inverse of the `.service` `renderSystemdUnits` writes, for what check needs. */
export function readSystemdService(service: string): InstalledJob | undefined {
  const lines = service.split('\n');
  const execStart = lines.find(line => line.startsWith('ExecStart='));
  const environment = lines
    .filter(line => line.startsWith('Environment='))
    .map(line => quotedWords(line, false)[0]);
  const value = (name: string) =>
    environment.find(entry => entry?.startsWith(`${name}=`))?.slice(name.length + 1);
  const home = value('ARCHON_HOME');
  const path = value('PATH');
  const key = value(SCHEDULE_KEY_ENV);
  if (execStart === undefined || home === undefined) return undefined;
  return {
    archonHome: home,
    programArguments: quotedWords(execStart, true),
    ...(path === undefined ? {} : { path }),
    ...(key === undefined ? {} : { key }),
  };
}

const SERVICE_PROPERTIES = [
  'ActiveState',
  'Result',
  'ExecMainCode',
  'ExecMainStatus',
  'ExecMainExitTimestampMonotonic',
];
/** `ExecMainCode`'s values (`CLD_KILLED`, `CLD_DUMPED`): a signal ended the process. */
const ENDED_BY_SIGNAL = ['2', '3'];
/** systemd's own exit statuses for a command it could not set up or run, such as 203 (EXEC). */
const SETUP_STATUS = { first: 200, last: 243 };

/** What `systemctl show` says about the service's last start; undefined when it never started. */
function lastStart(shown: string): LastStart | undefined {
  const value = new Map(
    shown.split('\n').map(line => {
      const at = line.indexOf('=');
      return [line.slice(0, at), line.slice(at + 1)];
    })
  );
  // A `oneshot` service is activating for as long as its command runs.
  if (value.get('ActiveState') === 'activating') return { state: 'running' };
  const result = value.get('Result');
  const status = value.get('ExecMainStatus');
  if (result === undefined || status === undefined) return undefined;
  if (value.get('ExecMainExitTimestampMonotonic') === '0')
    return result === 'success'
      ? undefined
      : { state: 'refused', reason: `systemd could not start its command (${result})` };
  if (ENDED_BY_SIGNAL.includes(value.get('ExecMainCode') ?? ''))
    return { state: 'exited', code: null, reason: `signal ${status} (${result})` };
  const code = Number(status);
  return code >= SETUP_STATUS.first && code <= SETUP_STATUS.last
    ? { state: 'refused', reason: `systemd could not run its command (status ${status})` }
    : { state: 'exited', code };
}

function userUnitDirectory(): string {
  const configHome = process.env.XDG_CONFIG_HOME;
  return join(
    configHome && isAbsolute(configHome) ? configHome : join(homedir(), '.config'),
    'systemd',
    'user'
  );
}

export function systemdBackend(run: RunCommand, options: NativeScheduleOptions): ScheduleBackend {
  const directory = options.systemdUserDirectory ?? userUnitDirectory();
  const timer = (label: string): string => `${label}.timer`;
  const paths = (label: string): [string, string] => [
    join(directory, timer(label)),
    join(directory, `${label}.service`),
  ];
  const systemctl = async (...args: string[]): Promise<void> => {
    await run(SYSTEMCTL, ['--user', ...args]);
  };

  const recorded = {
    path: (label: string) => paths(label)[1],
    read: readSystemdService,
  };
  return {
    scheduler: 'systemctl --user',
    interval: {
      path: label => paths(label)[0],
      read: unit => {
        const seconds = /^OnUnitActiveSec=(\d+)s$/m.exec(unit.toString('utf8'))?.[1];
        return seconds === undefined ? undefined : Number(seconds);
      },
    },
    filePaths: paths,
    recorded,
    render: job => {
      const [timerPath, servicePath] = paths(job.label);
      const units = renderSystemdUnits(job);
      return [
        { path: timerPath, contents: units.timer },
        { path: servicePath, contents: units.service },
      ];
    },
    probe: () => systemctl('show-environment'),
    loaded: async label => {
      const active = await systemctl('is-active', '--quiet', timer(label)).then(
        () => true,
        () => false
      );
      if (!active) return undefined;
      // The timer is loaded whether or not systemd then tells how its service last ended.
      const shown = await run(SYSTEMCTL, [
        '--user',
        'show',
        `${label}.service`,
        `--property=${SERVICE_PROPERTIES.join(',')}`,
      ]).catch(() => '');
      const started = lastStart(shown);
      return started === undefined ? {} : { lastStart: started };
    },
    register: async job => {
      await systemctl('daemon-reload');
      await systemctl('enable', '--now', timer(job.label));
    },
    unregister: label => systemctl('disable', '--now', timer(label)),
    afterRemove: () => systemctl('daemon-reload'),
    installed: async () =>
      readInstalled(
        await installedLabels(directory, '.service'),
        recorded.path,
        recorded.read,
        label =>
          `${SYSTEMCTL} --user disable --now ${timer(label)}, then delete ${paths(label).join(' and ')} and run ${SYSTEMCTL} --user daemon-reload`
      ),
  };
}

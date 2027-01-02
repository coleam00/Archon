/**
 * Windows: a Task Scheduler task under `\Archon\`. A task has no environment of its own, so
 * it runs a `.cmd` wrapper that sets `ARCHON_HOME`, `PATH` and a keyed job's launch key before
 * the command. The task starts the wrapper through archon's schedule launcher, which keeps
 * every window the tick opens off the operator's screen (`windows-hidden-desktop.ts`).
 */
import { unlink } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { scheduledCliProgramArguments } from '../utils/cli-program-arguments';
import { SCHEDULE_LAUNCH_FLAG } from './schedule-launch-flag';
import { lastStartOf, scheduleStartRecordPath, type TaskRun } from './schedule-start-record';
import {
  installedLabels,
  readInstalled,
  type InstalledJob,
  type LastStart,
  type LoadedJob,
  type NativeScheduleOptions,
  type RunCommand,
  type ScheduleBackend,
  type ScheduledJob,
  SCHEDULE_KEY_ENV,
  scheduledJobEnvironment,
} from './native-schedule';

const SCHTASKS = 'schtasks.exe';
/** Task Scheduler's repetition interval range. */
const MIN_INTERVAL_SECONDS = 60;
const MAX_INTERVAL_SECONDS = 31 * 24 * 60 * 60;

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/** cmd cannot quote a `"`, and a line break would end the command. */
function cmdValue(value: string): string {
  if (/["\r\n\0]/.test(value)) {
    throw new Error(
      'A Task Scheduler schedule value must not contain a double quote, line break or NUL character'
    );
  }
  return value.replaceAll('%', '%%');
}

/** Windows argv quoting: backslashes before the closing quote would escape it. */
function cmdArgument(value: string): string {
  return `"${cmdValue(value).replace(/(\\+)$/, '$1$1')}"`;
}

function taskName(label: string): string {
  return `\\Archon\\${label}`;
}

function wrapperPath(archonHome: string, label: string): string {
  return join(archonHome, 'schedules', `${label}.cmd`);
}

function definitionPath(archonHome: string, label: string): string {
  return join(archonHome, 'schedules', `${label}.xml`);
}

export function renderTaskWrapper(job: ScheduledJob): string {
  const command = job.programArguments.map(cmdArgument).join(' ');
  const output = job.output === 'log' ? `>> ${cmdArgument(job.log)} 2>&1` : '>nul 2>&1';
  // chcp runs before PATH is replaced and lets cmd read the UTF-8 lines that follow.
  return [
    '@echo off',
    'chcp 65001 >nul',
    ...Object.entries(scheduledJobEnvironment(job)).map(
      ([name, value]) => `set "${name}=${cmdValue(value)}"`
    ),
    `(cd /d ${cmdArgument(job.workingDirectory)} && ${command}) ${output}`,
    '',
  ].join('\r\n');
}

/** The inverse of `cmdArgument`, given the text between its quotes. */
function cmdArgumentValue(quoted: string): string {
  return quoted.replace(/(\\+)$/, run => run.slice(run.length / 2)).replaceAll('%%', '%');
}

/** The inverse of `renderTaskWrapper` for what check needs; undefined for any other file. */
export function readTaskWrapper(wrapper: string): InstalledJob | undefined {
  const lines = wrapper.split('\r\n');
  const value = (name: string) =>
    lines
      .map(line => (line.startsWith(`set "${name}=`) && line.endsWith('"') ? line : undefined))
      .find(line => line !== undefined)
      ?.slice(`set "${name}=`.length, -1)
      .replaceAll('%%', '%');
  const home = value('ARCHON_HOME');
  const path = value('PATH');
  const key = value(SCHEDULE_KEY_ENV);
  const command = lines
    .map(line => /^\(cd \/d "[^"]*" && (.*)\) (?:>> "[^"]*" 2>&1|>nul 2>&1)$/.exec(line)?.[1])
    .find(value => value !== undefined);
  if (home === undefined || command === undefined) return undefined;
  return {
    archonHome: home,
    programArguments: [...command.matchAll(/"([^"]*)"/g)].map(match => cmdArgumentValue(match[1])),
    ...(path === undefined ? {} : { path }),
    ...(key === undefined ? {} : { key }),
  };
}

export function renderTaskDefinition(
  job: ScheduledJob,
  userId: string,
  launcher: readonly [string, ...string[]]
): string {
  const seconds = job.schedule.intervalSeconds;
  if (seconds % 60 !== 0 || seconds < MIN_INTERVAL_SECONDS || seconds > MAX_INTERVAL_SECONDS) {
    throw new Error(
      `Task Scheduler repeats a task every whole number of minutes from 1 minute to 31 days; ${String(seconds)} seconds is not one.`
    );
  }
  // Task Scheduler expands %NAME% in the action's arguments, and there is no escape for it.
  if (job.archonHome.includes('%')) {
    throw new Error('A Task Scheduler schedule cannot use an ARCHON_HOME that contains %');
  }
  if (launcher.some(argument => argument.includes('%'))) {
    throw new Error('A Task Scheduler schedule cannot run an archon whose path contains %');
  }
  const user = escapeXml(userId);
  const launch = [...launcher, SCHEDULE_LAUNCH_FLAG, wrapperPath(job.archonHome, job.label)]
    .map(argument => escapeXml(cmdArgument(argument)))
    .join(' ');
  const logon = job.schedule.runAtLoad
    ? `
    <LogonTrigger><UserId>${user}</UserId><Enabled>true</Enabled></LogonTrigger>`
    : '';
  // A fixed past StartBoundary keeps the rendering identical across installs. The settings
  // match launchd: no overlapping runs, no time limit, no replay of missed runs, and runs on
  // battery. InteractiveToken runs as the logged-on user, so the Credential Manager that gh
  // and Git Credential Manager use stays readable. The action is the launcher under
  // `conhost --headless`, so the tick's first console has no window; the launcher puts the
  // wrapper, and everything the run starts, on a desktop nobody looks at.
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Archon schedule ${escapeXml(job.label)}</Description></RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <StartBoundary>2000-01-01T00:00:00</StartBoundary>
      <Repetition><Interval>PT${String(seconds / 60)}M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>
      <Enabled>true</Enabled>
    </TimeTrigger>${logon}
  </Triggers>
  <Principals><Principal id="Author"><UserId>${user}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>false</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author"><Exec>
    <Command>%SystemRoot%\\System32\\conhost.exe</Command>
    <Arguments>--headless ${launch}</Arguments>
  </Exec></Actions>
</Task>
`;
}

/** The encoding the XML declares, with a byte-order mark, as Task Scheduler exports it. */
function utf16le(value: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(value, 'utf16le')]);
}

function defaultUserId(): string {
  const { username } = userInfo();
  const domain = process.env.USERDOMAIN;
  return domain ? `${domain}\\${username}` : username;
}

/** `TASK_STATE_RUNNING`, and the last result of a task that has never run. */
const TASK_RUNNING = '4';
const TASK_HAS_NOT_RUN = '267011';

/**
 * Prints when the task last started, in UTC, its state and its last result. It asks the Task
 * Scheduler COM API: what `schtasks` prints is in the language of Windows. It uses no cmdlet, as
 * Windows PowerShell started below PowerShell 7 inherits a module path its own do not load from.
 */
function taskRunScript(label: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$service = [Activator]::CreateInstance([type]::GetTypeFromProgID('Schedule.Service'))",
    '$service.Connect()',
    `$task = $service.GetFolder('\\Archon').GetTask('${label}')`,
    "[Console]::Out.Write(('{0:o} {1} {2}' -f $task.LastRunTime.ToUniversalTime(), [int]$task.State, $task.LastTaskResult))",
  ].join('; ');
}

/** The run `taskRunScript` printed; undefined for a task that has never run. */
function readTaskRun(printed: string): TaskRun | undefined {
  const [startedAt = '', state, result] = printed.trim().split(' ');
  if (state === undefined || Number.isNaN(Date.parse(startedAt)))
    throw new Error(`Task Scheduler gave no last run time: ${printed}`);
  const running = state === TASK_RUNNING;
  if (!running && result === TASK_HAS_NOT_RUN) return undefined;
  return { startedAt: new Date(startedAt).toISOString(), running };
}

export function taskSchedulerBackend(
  run: RunCommand,
  archonHome: string,
  options: NativeScheduleOptions
): ScheduleBackend {
  const startRecord = (label: string): string =>
    scheduleStartRecordPath(wrapperPath(archonHome, label));
  const registered = (label: string): Promise<boolean> =>
    run(SCHTASKS, ['/Query', '/TN', taskName(label)]).then(
      () => true,
      () => false
    );
  const lastStart = async (label: string): Promise<LastStart | undefined> => {
    try {
      const printed = await run('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        taskRunScript(label),
      ]);
      const last = readTaskRun(printed);
      return last && lastStartOf(last, startRecord(label));
    } catch (error) {
      // Without it, the launcher's record could be of any earlier start.
      const why = error instanceof Error ? error.message : String(error);
      return { state: 'unrecorded', reason: `Task Scheduler did not say when it last ran: ${why}` };
    }
  };
  const loaded = async (label: string): Promise<LoadedJob | undefined> => {
    if (!(await registered(label))) return undefined;
    const started = await lastStart(label);
    return started === undefined ? {} : { lastStart: started };
  };
  const deleteTask = async (label: string): Promise<void> => {
    await run(SCHTASKS, ['/Delete', '/TN', taskName(label), '/F']);
  };

  const recorded = {
    path: (label: string) => wrapperPath(archonHome, label),
    read: readTaskWrapper,
  };
  return {
    scheduler: 'Task Scheduler',
    interval: {
      path: label => definitionPath(archonHome, label),
      // `utf16le` writes a byte-order mark before the XML.
      read: definition => {
        const minutes = /<Interval>PT(\d+)M<\/Interval>/.exec(
          definition.subarray(2).toString('utf16le')
        )?.[1];
        return minutes === undefined ? undefined : Number(minutes) * 60;
      },
    },
    filePaths: label => [definitionPath(archonHome, label), wrapperPath(archonHome, label)],
    recorded,
    render: job => [
      {
        path: definitionPath(archonHome, job.label),
        contents: utf16le(
          renderTaskDefinition(
            job,
            options.windowsUserId ?? defaultUserId(),
            options.windowsLauncher ?? scheduledCliProgramArguments()
          )
        ),
      },
      { path: wrapperPath(archonHome, job.label), contents: renderTaskWrapper(job) },
    ],
    loaded,
    register: async job => {
      const name = taskName(job.label);
      await run(SCHTASKS, [
        '/Create',
        '/TN',
        name,
        '/XML',
        definitionPath(archonHome, job.label),
        '/F',
      ]);
      if (!job.schedule.runAtLoad) return;
      try {
        await run(SCHTASKS, ['/Run', '/TN', name]);
      } catch (error) {
        // Install rolls back the files it wrote; the task must go with them.
        await deleteTask(job.label).catch(() => undefined);
        throw error;
      }
    },
    unregister: async label => {
      if (await registered(label)) await deleteTask(label);
      // A job installed again under this label has not started yet.
      await unlink(startRecord(label)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    },
    installed: async () =>
      readInstalled(
        await installedLabels(join(archonHome, 'schedules'), '.cmd'),
        recorded.path,
        recorded.read,
        label =>
          `${SCHTASKS} /Delete /TN ${taskName(label)} /F, then delete ${definitionPath(archonHome, label)} and ${wrapperPath(archonHome, label)}`
      ),
  };
}

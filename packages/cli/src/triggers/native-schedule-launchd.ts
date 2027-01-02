/** macOS: a per-user LaunchAgent in the GUI domain. */
import { homedir } from 'node:os';
import { join } from 'node:path';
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

const LAUNCHCTL = '/bin/launchctl';

/**
 * What launchd starts for a job, in front of the job's own command, whose arguments reach `exec`
 * unread by the shell. launchd holds a job it loads at login to the code hash of the program it
 * starts, and refuses the first start after that program changed. Each Archon release has another
 * hash; an update of Archon does not change `/bin/sh`. `exec` keeps the process, so signals and
 * the exit code stay the job's own. A job `withoutLauncher` starts its command directly.
 */
const LAUNCHER = ['/bin/sh', '-c', 'exec "$@"', 'archon'] as const;

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

const XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function unescapeXml(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => XML_ENTITIES[name]);
}

function xmlString(value: string): string {
  return `<string>${escapeXml(value)}</string>`;
}

export function renderMacosLaunchAgent(job: ScheduledJob): string {
  const programArguments = [...(job.withoutLauncher ? [] : LAUNCHER), ...job.programArguments]
    .map(argument => `      ${xmlString(argument)}`)
    .join('\n');
  const environment = Object.entries(scheduledJobEnvironment(job))
    .map(([name, value]) => `      <key>${escapeXml(name)}</key>\n      ${xmlString(value)}`)
    .join('\n');
  // launchd creates and appends to these files; without them it discards the output.
  const output =
    job.output === 'log'
      ? `    <key>StandardOutPath</key>
    ${xmlString(job.log)}
    <key>StandardErrorPath</key>
    ${xmlString(job.log)}
`
      : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    ${xmlString(job.label)}
    <key>ProgramArguments</key>
    <array>
${programArguments}
    </array>
    <key>WorkingDirectory</key>
    ${xmlString(job.workingDirectory)}
    <key>EnvironmentVariables</key>
    <dict>
${environment}
    </dict>
    <key>StartInterval</key>
    <integer>${String(job.schedule.intervalSeconds)}</integer>
    <key>RunAtLoad</key>
    <${job.schedule.runAtLoad ? 'true' : 'false'}/>
${output}  </dict>
</plist>
`;
}

/**
 * The inverse of `renderMacosLaunchAgent` for what check needs; undefined for any other plist.
 * The arguments of a job `withoutLauncher`, or of one an earlier release installed, are returned
 * as they are.
 */
export function readMacosLaunchAgent(plist: string): InstalledJob | undefined {
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1];
  const value = (key: string) =>
    new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(plist)?.[1];
  const home = value('ARCHON_HOME');
  const path = value('PATH');
  const key = value(SCHEDULE_KEY_ENV);
  if (array === undefined || home === undefined) return undefined;
  const started = [...array.matchAll(/<string>([^<]*)<\/string>/g)].map(match =>
    unescapeXml(match[1])
  );
  const launched = LAUNCHER.every((argument, index) => started[index] === argument);
  const programArguments = launched ? started.slice(LAUNCHER.length) : started;
  return {
    archonHome: unescapeXml(home),
    programArguments,
    ...(path === undefined ? {} : { path: unescapeXml(path) }),
    ...(key === undefined ? {} : { key: unescapeXml(key) }),
  };
}

/** The codes `/bin/sh` exits with when `LAUNCHER`'s `exec` finds no program, or cannot run it. */
const SHELL_COULD_NOT_EXEC = [126, 127];
/** The code launchd reports (EX_CONFIG) for a program it could not run itself. */
const LAUNCHD_COULD_NOT_RUN = 78;

/**
 * What `launchctl print` says about the job's last start; undefined when it says nothing this
 * knows. macOS can refuse the first start after an update of a job that starts archon without
 * `LAUNCHER`: the wake job, or one an earlier release installed.
 *
 * This reads vendor text because launchd says it nowhere else: `launchctl list` gives only a
 * number. So it may only add to a report, never decide an action, and text it does not know
 * reads as an unknown start.
 */
function lastStart(printed: string, startAgain: string): LastStart | undefined {
  // The job's own lines have one tab; the blocks nested in it repeat keys such as `state`.
  const own = new Map(
    [...printed.matchAll(/^\t([^\t\n=][^\n=]*) = (.*)$/gm)].map(([, key, value]) => [key, value])
  );
  // A run that follows a refusal or a failure still shows its predecessor's exit.
  if (own.get('state') === 'running') return { state: 'running' };
  const exitReason = own.get('last exit reason');
  const exitCode = own.get('last exit code');
  if (own.get('job state') === 'spawn failed' || exitReason?.startsWith('OS_REASON_CODESIGNING'))
    return { state: 'refused', reason: exitReason ?? exitCode ?? 'spawn failed', startAgain };
  const signal = own.get('last terminating signal');
  if (signal !== undefined) return { state: 'exited', code: null, reason: signal };
  // `3`, or `75: EX_TEMPFAIL` for a code sysexits.h names.
  const code = /^(\d+)(?:: .*)?$/.exec(exitCode ?? '')?.[1];
  if (code === undefined) return undefined;
  return [...SHELL_COULD_NOT_EXEC, LAUNCHD_COULD_NOT_RUN].includes(Number(code))
    ? { state: 'refused', reason: `its start command could not run archon (exit code ${code})` }
    : { state: 'exited', code: Number(code) };
}

export function launchdBackend(run: RunCommand, options: NativeScheduleOptions): ScheduleBackend {
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) throw new Error('Cannot determine the macOS user launchd domain');
  const domain = `gui/${String(uid)}`;
  const directory = options.launchAgentsDirectory ?? join(homedir(), 'Library', 'LaunchAgents');
  const plistPath = (label: string): string => join(directory, `${label}.plist`);
  const loaded = async (label: string): Promise<LoadedJob | undefined> => {
    const job = `${domain}/${label}`;
    const printed = await run(LAUNCHCTL, ['print', job]).catch(() => undefined);
    if (printed === undefined) return undefined;
    const started = lastStart(printed, `${LAUNCHCTL} kickstart ${job}`);
    return started === undefined ? {} : { lastStart: started };
  };

  const recorded = { path: plistPath, read: readMacosLaunchAgent };
  return {
    scheduler: 'launchd',
    interval: {
      path: plistPath,
      read: plist => {
        const seconds = /<key>StartInterval<\/key>\s*<integer>(\d+)<\/integer>/.exec(
          plist.toString('utf8')
        )?.[1];
        return seconds === undefined ? undefined : Number(seconds);
      },
    },
    filePaths: label => [plistPath(label)],
    render: job => [{ path: plistPath(job.label), contents: renderMacosLaunchAgent(job) }],
    recorded,
    loaded,
    register: async job => {
      await run(LAUNCHCTL, ['bootstrap', domain, plistPath(job.label)]);
    },
    installed: async () =>
      readInstalled(
        await installedLabels(directory, '.plist'),
        recorded.path,
        recorded.read,
        label => `${LAUNCHCTL} bootout ${domain}/${label}, then delete ${plistPath(label)}`
      ),
    // bootout fails for a plist launchd has not loaded, which would strand its file.
    unregister: async label => {
      if (await loaded(label)) await run(LAUNCHCTL, ['bootout', domain, plistPath(label)]);
    },
  };
}

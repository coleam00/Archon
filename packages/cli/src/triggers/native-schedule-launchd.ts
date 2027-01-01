/** macOS: a per-user LaunchAgent in the GUI domain. */
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  installedLabels,
  readInstalled,
  type InstalledJob,
  type LoadedJob,
  type NativeScheduleOptions,
  type RunCommand,
  type ScheduleBackend,
  type ScheduledJob,
  SCHEDULE_KEY_ENV,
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
      <key>ARCHON_HOME</key>
      ${xmlString(job.archonHome)}
      <key>PATH</key>
      ${xmlString(job.path)}
${
  job.key === undefined
    ? ''
    : `      <key>${SCHEDULE_KEY_ENV}</key>
      ${xmlString(job.key)}
`
}    </dict>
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

/**
 * Why launchd could not start the job the last time it tried, from what `launchctl print` says;
 * undefined when it reports no failed start. macOS can refuse the first start after an update of
 * a job that starts archon without `LAUNCHER`: the wake job, or one an earlier release installed.
 *
 * This reads vendor text because launchd says it nowhere else: `launchctl list` gives only a
 * signal number. So it may only add to a report, never decide an action, and text it does not
 * know reads as no failure.
 */
function failedStart(printed: string): string | undefined {
  // The job's own lines have one tab; the blocks nested in it repeat keys such as `state`.
  const own = new Map(
    [...printed.matchAll(/^\t([^\t\n=][^\n=]*) = (.*)$/gm)].map(([, key, value]) => [key, value])
  );
  const exitReason = own.get('last exit reason');
  const spawnFailed = own.get('job state') === 'spawn failed';
  // A run that follows a refusal still shows the refusal as its last exit.
  if (own.get('state') === 'running') return undefined;
  if (!spawnFailed && !exitReason?.startsWith('OS_REASON_CODESIGNING')) return undefined;
  return exitReason ?? own.get('last exit code') ?? 'spawn failed';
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
    const reason = failedStart(printed);
    if (reason === undefined) return {};
    return { startFailure: { reason, startAgain: `${LAUNCHCTL} kickstart ${job}` } };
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

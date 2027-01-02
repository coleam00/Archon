/**
 * Installs the merged cleanup timer and the wake job on this machine's own scheduler (launchd,
 * systemd or Task Scheduler), and fails unless their `schedule status` says, as text and as
 * JSON, how each last run ended:
 *   1. on a home whose database does not open: failed, with the reason;
 *   2. once the home is repaired: succeeded;
 *   3. once the program its scheduler starts does not run: failed, with the scheduler's reason,
 *      although the run before it succeeded.
 * `.github/workflows/schedule-results.yml` runs it on each system. The home is a new scratch
 * directory, whose jobs have ids of their own, and both jobs are removed at the end.
 *
 * Usage: bun scripts/schedule-results.ts
 */
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';

const DEADLINE_MS = 45_000;
const WINDOWS = process.platform === 'win32';
const CLI = resolve(import.meta.dir, '..', 'packages', 'cli', 'src', 'cli.ts');
const JOBS = {
  cleanup: ['isolation', 'cleanup', 'schedule'],
  wake: ['workflow', 'wake', 'schedule'],
} as const;
type Job = keyof typeof JOBS;

const root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-schedule-results-')));
const home = join(root, 'home');
const database = join(home, 'archon.db');
/** The Bun the jobs run, so that breaking it breaks nothing else. */
const jobBun = join(root, WINDOWS ? 'job-bun.exe' : 'job-bun');

interface Status {
  path: string;
  lastStart?: { state: string; reason?: string };
  lastPass?: { pid: number };
  lastRun: { outcome: string; reason?: string };
}

function run(command: string, args: readonly string[]): string {
  const ran = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ARCHON_HOME: home, DATABASE_URL: '', ARCHON_TELEMETRY_DISABLED: '1' },
  });
  if (ran.error) throw ran.error;
  if (ran.status !== 0)
    throw new Error(`${[command, ...args].join(' ')}: exit ${String(ran.status)}\n${ran.stderr}`);
  return ran.stdout;
}
const archon = (bun: string, job: Job, ...args: string[]): string =>
  run(bun, ['--no-env-file', CLI, ...JOBS[job], ...args]);
const statusOf = (job: Job): Status =>
  JSON.parse(archon(process.execPath, job, 'status', '--json')) as Status;

/** Starts the job through its scheduler, ending a run that still goes on. */
function startAgain(job: Job): void {
  const { path, lastPass } = statusOf(job);
  const label = basename(path, extname(path));
  if (process.platform === 'darwin')
    run('/bin/launchctl', ['kickstart', '-k', `gui/${String(process.getuid?.())}/${label}`]);
  else if (WINDOWS) {
    // It fails when no run goes on.
    spawnSync('schtasks.exe', ['/End', '/TN', `\\Archon\\${label}`]);
    // It ends the task's own process and leaves the watcher, which would go on recording passes.
    if (lastPass !== undefined) spawnSync('taskkill.exe', ['/F', '/PID', String(lastPass.pid)]);
    run('schtasks.exe', ['/Run', '/TN', `\\Archon\\${label}`]);
  } else run('systemctl', ['--user', 'restart', '--no-block', `${label}.service`]);
}

const lines: string[] = [];
let missed = false;

/**
 * Waits until `status` says `outcome`, with a reason when it failed, which is the scheduler's own
 * when its `lastStart` is the cause. Keeps what it said.
 */
async function expectOutcome(
  step: string,
  job: Job,
  outcome: 'failed' | 'succeeded',
  lastStart?: string
): Promise<void> {
  const deadline = Date.now() + DEADLINE_MS;
  let seen: Status;
  let holds: boolean;
  do {
    await Bun.sleep(1000);
    seen = statusOf(job);
    holds =
      seen.lastRun.outcome === outcome &&
      (outcome === 'succeeded' || Boolean(seen.lastRun.reason)) &&
      (lastStart === undefined ||
        (seen.lastStart?.state === lastStart &&
          seen.lastRun.reason?.includes(seen.lastStart.reason ?? '') === true));
  } while (!holds && Date.now() < deadline);
  const text = archon(process.execPath, job, 'status').trim();
  const shown = holds && text.includes(outcome) && text.includes(seen.lastRun.reason ?? '');
  if (!shown) missed = true;
  lines.push(
    `${shown ? 'ok' : 'MISSED'}: ${step}: ${job} should be ${outcome}`,
    `  json: ${JSON.stringify({ lastRun: seen.lastRun, lastStart: seen.lastStart })}`,
    `  text: ${text}`
  );
}

const jobs = Object.keys(JOBS) as Job[];
mkdirSync(home);
// A job sees only ARCHON_HOME and PATH, and the home's own `.env`.
writeFileSync(join(home, '.env'), 'ARCHON_TELEMETRY_DISABLED=1\nDATABASE_URL=\n');
copyFileSync(process.execPath, jobBun);
writeFileSync(database, 'not a database');
try {
  for (const job of jobs) archon(jobBun, job, 'install');
  for (const job of jobs) await expectOutcome('a database that does not open', job, 'failed');

  rmSync(database);
  for (const job of jobs) startAgain(job);
  for (const job of jobs) await expectOutcome('the home is repaired', job, 'succeeded');

  if (WINDOWS) {
    // Windows has no execute permission to take away, and does not let go of a program that
    // runs, but it can be renamed: the file in its place is there and is no program.
    renameSync(jobBun, `${jobBun}.was`);
    writeFileSync(jobBun, 'not a program');
  } else chmodSync(jobBun, 0o644);
  for (const job of jobs) startAgain(job);
  for (const job of jobs)
    await expectOutcome('the job cannot start Archon', job, 'failed', 'refused');
} finally {
  for (const job of jobs)
    try {
      archon(process.execPath, job, 'remove');
    } catch (error) {
      missed = true;
      lines.push(`MISSED: ${job} was not removed: ${String(error)}`);
    }
  console.log(lines.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `## Schedule results on ${process.platform}\n\n\`\`\`text\n${lines.join('\n')}\n\`\`\`\n`
    );
}
// The runner is thrown away; a watcher that is still ending may hold the directory on Windows.
if (!WINDOWS) rmSync(root, { recursive: true, force: true });
process.exit(missed ? 1 : 0);

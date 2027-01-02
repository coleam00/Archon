/**
 * What the commands that manage one of this install's native schedules share: the operation
 * words, the output envelope and exit codes, how a job's last run ended, and the text for a job
 * the scheduler cannot run.
 * The trigger timers and the wake job keep envelopes of their own.
 */
import {
  type LastStart,
  type NativeScheduleStatus,
  type ScheduledExecutable,
  ScheduleDiffersError,
} from '../triggers/native-schedule';
import type { PlainExit } from '../utils/exit-codes';
import { CommandRefused, refused } from '../utils/print-refusal';
import { writeStdout } from '../utils/stdout';
import { WrongUse } from '../utils/wrong-use';

export type ScheduleOperation = 'install' | 'remove' | 'status';

/** The one operation `args` names; anything else is a wrong use. */
export function parseScheduleOperation(args: readonly string[]): ScheduleOperation {
  const [operation] = args;
  if (operation !== 'install' && operation !== 'remove' && operation !== 'status')
    throw new WrongUse();
  return operation;
}

/** What one schedule operation did: its result and text. */
export interface ScheduleOutcome {
  result: Record<string, unknown>;
  text: string;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * What stopped operation `action` of the schedule command `path`, for the CLI's error handler to
 * print: a refusal or a wrong use it threw, or the refusal of a job that differs from the
 * installed one, whose text is its message alone. Undefined for any other failure.
 */
export function scheduleRefusal(
  path: 'home backup-schedule' | 'isolation cleanup schedule' | 'workflow wake',
  action: string,
  error: unknown
): CommandRefused | WrongUse | undefined {
  if (error instanceof CommandRefused || error instanceof WrongUse) return error;
  if (!(error instanceof ScheduleDiffersError)) return undefined;
  const { message } = error;
  return refused(
    path,
    { code: 'schedule_differs', message },
    { beside: { action }, text: message }
  );
}

/**
 * Run `operation` of the schedule command `path` and print its result as
 * `{ ok, action, ...result }` with `--json`, else its text. Its refusal and a wrong use are thrown.
 */
export async function runScheduleCommand(
  path: 'home backup-schedule' | 'isolation cleanup schedule',
  operation: string | undefined,
  json: boolean,
  outcome: () => Promise<ScheduleOutcome>
): Promise<PlainExit> {
  const action = `${path} ${operation ?? ''}`.trim();
  try {
    const { result, text } = await outcome();
    await writeStdout(`${json ? JSON.stringify({ ok: true, action, ...result }) : text}\n`);
    return 0;
  } catch (error) {
    const refusal = scheduleRefusal(path, action, error);
    if (refusal !== undefined) throw refusal;
    if (json)
      await writeStdout(`${JSON.stringify({ ok: false, action, error: errorMessage(error) })}\n`);
    else console.error(errorMessage(error));
    return 1;
  }
}

/**
 * Why the scheduler cannot run the installed job `noun` names, with `repair`; undefined when
 * it can. Install refuses a definition that differs from the installed one, which an older
 * job's executable can, so a repair is always remove, then install.
 */
export function describeScheduleHealth(
  noun: string,
  status: ScheduledExecutable & Pick<NativeScheduleStatus, 'path' | 'registered'>,
  repair: string
): string | undefined {
  if (status.executableMissing)
    return `The ${noun} runs ${status.executable}, which no longer exists, so the scheduler cannot start it: ${status.path}. ${repair}`;
  if (!status.registered)
    return `The ${noun} is installed, but the scheduler has not loaded it: ${status.path}. ${repair}`;
  return undefined;
}

/** How the last run of a scheduled job ended, as every schedule status reports it. */
export type LastRun =
  | { outcome: 'succeeded'; at: string }
  | { outcome: 'failed'; reason: string; at?: string }
  | { outcome: 'running' }
  | { outcome: 'unknown'; reason: string };

/** What the job itself recorded of its last run, or why nothing it recorded says. */
export type JobResult =
  { recorded: true; ok: boolean; at: string; text: string } | { recorded: false; reason: string };

type ScheduledStart = ScheduledExecutable & Pick<NativeScheduleStatus, 'registered' | 'lastStart'>;

/**
 * What the scheduler alone decides of the last run: that the job cannot run or is not loaded, or
 * how its last start went (`startVerdict`). Undefined when the job's own `result` must say.
 * `cleanExits` are the exit codes that are no failure.
 */
export function schedulerVerdict(
  status: ScheduledStart,
  result: JobResult,
  cleanExits: readonly number[] = [0]
): LastRun | undefined {
  if (status.executableMissing)
    return { outcome: 'failed', reason: `${status.executable} no longer exists` };
  if (!status.registered)
    return { outcome: 'unknown', reason: 'the scheduler has not loaded the job' };
  return status.lastStart && startVerdict(status.lastStart, result, cleanExits);
}

/**
 * What a job's last start decides of its last run. A start that looks as if it never ran, or
 * whose end nobody recorded, did run when the job recorded a result after it, and that result
 * then says how. A job that exited with a code may have recorded why, so its reason leads; the
 * scheduler's word stays beside it, since the record can be from an earlier run.
 */
function startVerdict(
  start: LastStart,
  result: JobResult,
  cleanExits: readonly number[]
): LastRun | undefined {
  if (start.state === 'running') return undefined;
  const at = start.at === undefined ? {} : { at: start.at };
  if (start.state === 'exited') {
    if (start.code === null)
      return { outcome: 'failed', reason: start.reason ?? 'it was stopped', ...at };
    if (cleanExits.includes(start.code)) return undefined;
    const exited = `exit code ${String(start.code)}`;
    return result.recorded && !result.ok
      ? { outcome: 'failed', reason: `${result.text} (${exited})`, at: start.at ?? result.at }
      : { outcome: 'failed', reason: exited, ...at };
  }
  if (recordedSince(result, start.at)) return undefined;
  return start.state === 'unrecorded'
    ? { outcome: 'unknown', reason: start.reason }
    : { outcome: 'failed', reason: `the scheduler could not start it: ${start.reason}`, ...at };
}

const recordedSince = (result: JobResult, at: string | undefined): boolean =>
  result.recorded && at !== undefined && Date.parse(result.at) >= Date.parse(at);

/**
 * How the last run ended of a job that runs and ends. A success needs the job's own record: a
 * job that exited 0 can have failed at part of its work, or have recorded nothing.
 */
export function lastRunOf(status: ScheduledStart, result: JobResult): LastRun {
  const verdict = schedulerVerdict(status, result);
  if (verdict !== undefined) return verdict;
  if (status.lastStart?.state === 'running') return { outcome: 'running' };
  if (!result.recorded) return { outcome: 'unknown', reason: result.reason };
  const { ok, at, text } = result;
  return ok ? { outcome: 'succeeded', at } : { outcome: 'failed', reason: text, at };
}

const sentence = (text: string): string => (text.endsWith('.') ? text : `${text}.`);

/** What the job last recorded, for a `LastRun` that does not rest on it. */
function earlierResult(result: JobResult): string {
  if (!result.recorded) return '';
  const { ok, at, text } = result;
  return ` The last result it recorded, at ${at}: ${ok ? 'succeeded' : 'failed'}: ${sentence(text)}`;
}

/**
 * How to start a job again that the scheduler refused to start. `repair` is for when that does
 * not help or the refusal returns: on macOS, each update can stop the next start of a job an
 * earlier release installed, until it is installed again.
 */
function startAgainText(lastStart: LastStart | undefined, repair: string): string {
  if (lastStart?.state !== 'refused' || lastStart.startAgain === undefined) return '';
  return ` This can follow an update that replaced the executable. Start it again with \`${lastStart.startAgain}\`. If status still says this afterwards, or says it again after another update: ${repair}`;
}

/** `lastRun` in words, with the job's own result when it rests on another fact. */
export function describeLastRun(
  lastRun: LastRun,
  result: JobResult,
  { lastStart }: Pick<NativeScheduleStatus, 'lastStart'>,
  repair: string
): string {
  switch (lastRun.outcome) {
    case 'succeeded':
      return `Its last run, at ${lastRun.at}, succeeded${result.recorded ? `: ${sentence(result.text)}` : '.'}`;
    case 'running':
      return `It is running now.${earlierResult(result)}`;
    case 'unknown':
      return `How its last run ended is unknown: ${sentence(lastRun.reason)}${earlierResult(result)}`;
    case 'failed': {
      const at = lastRun.at === undefined ? '' : `, at ${lastRun.at},`;
      // An earlier failure adds nothing to this one.
      const before = result.recorded && result.ok ? earlierResult(result) : '';
      return `Its last run${at} failed: ${sentence(lastRun.reason)}${before}${startAgainText(lastStart, repair)}`;
    }
  }
}

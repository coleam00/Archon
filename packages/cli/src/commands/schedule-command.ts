/**
 * What the commands that manage one of this install's native schedules share: the operation
 * words, the output envelope and exit codes, and the text for a job the scheduler cannot run.
 * The trigger timers and the wake job keep envelopes of their own.
 */
import {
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
  if (
    args.length !== 1 ||
    (operation !== 'install' && operation !== 'remove' && operation !== 'status')
  )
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

/**
 * That the scheduler could not start the job `noun` names the last time it tried, and how to
 * start it again; undefined when it reports no failed start. `repair` is for when that does not
 * help or the failure returns: on macOS, each update can stop the next start of a job an earlier
 * release installed, until it is installed again. Kept out of `describeScheduleHealth`, which
 * `archon update` refuses over for the wake job: a refused start there is over within seconds,
 * when the scheduler starts that job again.
 */
export function describeFailedStart(
  noun: string,
  { startFailure }: Pick<NativeScheduleStatus, 'startFailure'>,
  repair: string
): string | undefined {
  if (!startFailure) return undefined;
  return (
    `The ${noun} is installed, but the scheduler could not start its job the last time it tried (${startFailure.reason}). ` +
    'This can follow an update that replaced the executable. ' +
    `Start it again with \`${startFailure.startAgain}\`. If status still says this afterwards, or says it again after another update: ${repair}`
  );
}

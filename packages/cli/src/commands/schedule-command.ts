/**
 * What the commands that manage one of this install's native schedules share: the operation
 * words, the output envelope and exit codes, and the text for a job the scheduler cannot run.
 * The trigger timers and the wake job keep envelopes of their own.
 */
import type { NativeScheduleStatus, ScheduledExecutable } from '../triggers/native-schedule';
import { writeStdout } from '../utils/stdout';
import { REFUSAL_EXIT, type PlainExit } from '../utils/exit-codes';

export type ScheduleOperation = 'install' | 'remove' | 'status';

/** The one operation `args` names; throws `usage` for anything else. */
export function parseScheduleOperation(args: readonly string[], usage: string): ScheduleOperation {
  const [operation] = args;
  if (
    args.length !== 1 ||
    (operation !== 'install' && operation !== 'remove' && operation !== 'status')
  )
    throw new Error(usage);
  return operation;
}

/**
 * What one schedule operation did: its result and text, or a typed refusal, decided before
 * anything changed, such as a store a scheduled job could never back up.
 */
export type ScheduleOutcome =
  | { ok: true; result: Record<string, unknown>; text: string }
  | { ok: false; refusal: { code: string; message: string } };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Print `outcome`'s result as `{ ok, action, ...result }` with `--json`, else its text: 0 when
 * it did what was asked, 2 for a refusal, 1 when it threw.
 */
export async function runScheduleCommand(
  action: string,
  json: boolean,
  outcome: () => Promise<ScheduleOutcome>
): Promise<PlainExit | typeof REFUSAL_EXIT.code> {
  try {
    const done = await outcome();
    if (!done.ok) {
      if (json)
        await writeStdout(`${JSON.stringify({ ok: false, action, refusal: done.refusal })}\n`);
      else console.error(`Error: ${done.refusal.message}`);
      return REFUSAL_EXIT.code;
    }
    await writeStdout(
      `${json ? JSON.stringify({ ok: true, action, ...done.result }) : done.text}\n`
    );
    return 0;
  } catch (error) {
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

import type { Refusal } from '@archon/core/operations/operation';
import type { commandRefusals } from '../help-table/command-refusals';
import { refusalExit, type CliExit, type RefusingPath } from './exit-codes';
import { writeJsonLine } from './stdout';

/** How a refusal is printed where it differs from `Error: <message>` on stderr. */
export interface RefusalPrint {
  /** Fields the JSON document carries beside `refusal`. */
  beside?: Readonly<Record<string, unknown>>;
  /** What is printed without `--json`, in place of `Error: <message>`. */
  text?: string;
  /** Where that text goes. */
  to?: 'stdout' | 'stderr';
}

/** Print a refusal and return its exit code. The one place that prints one. */
export async function printRefusal(
  refusal: Refusal,
  json: boolean | undefined,
  { beside, text = `Error: ${refusal.message}`, to = 'stderr' }: RefusalPrint = {}
): Promise<CliExit> {
  if (json) await writeJsonLine({ ok: false, ...beside, refusal });
  else if (to === 'stdout') console.log(text);
  else console.error(text);
  return refusalExit();
}

/**
 * A command looked and decided no. Whatever throws it, the CLI's error handler prints it
 * (`reportCommandError`), so a command that catches its own failures lets it through. Built by
 * {@link refused}.
 */
export class CommandRefused extends Error {
  constructor(
    readonly refusal: Refusal,
    readonly print: RefusalPrint
  ) {
    super(refusal.message);
    this.name = 'CommandRefused';
  }
}

/** The codes command `P` declares; for several commands, those they all declare. */
export type RefusalCode<P extends RefusingPath> = keyof (typeof commandRefusals)[P] & string;

/** The refusal of command `path`, to throw. Its code must be one the command declares. */
export function refused<P extends RefusingPath, R extends Refusal & { code: RefusalCode<P> }>(
  _path: P,
  refusal: R,
  print: RefusalPrint = {}
): CommandRefused {
  return new CommandRefused(refusal, print);
}

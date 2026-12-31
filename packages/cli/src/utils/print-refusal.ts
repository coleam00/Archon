import type { Refusal } from '@archon/core/operations/operation';
import { refusalExit, type CliExit } from './exit-codes';
import { writeJsonLine } from './stdout';

/** Print a refusal and return its exit code. `text` replaces `Error: <message>` outside `--json`. */
export async function printRefusal<R extends Refusal>(
  refusal: R,
  json: boolean | undefined,
  text?: (refusal: R) => string
): Promise<CliExit> {
  if (json) await writeJsonLine({ ok: false, refusal });
  else console.error(text?.(refusal) ?? `Error: ${refusal.message}`);
  return refusalExit();
}

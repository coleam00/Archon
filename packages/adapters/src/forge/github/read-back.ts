/** How a GitHub write waits for GitHub's reads to catch up with an earlier write or push. */

import type { Sleep } from './api';

/**
 * GitHub can acknowledge a write or a push before its reads show it, so a read repeats after
 * each of these waits. Their sum must stay well below the time the host gives a plugin process
 * (`FORGE_PLUGIN_TIMEOUT_MS`): a killed plugin reports a timeout instead of the acknowledged
 * write.
 */
const READ_BACK_WAITS_MS = [1_000, 2_000, 3_000, 4_000, 5_000];

/** A fresh wait budget; a request that reads back several writes shares one. */
export function readBackWaits(): Iterator<number> {
  return READ_BACK_WAITS_MS.values();
}

/**
 * Reads until `done` accepts what was read or the waits run out, and returns the last
 * observation either way, so the caller decides what it means and can report what it saw. Only the
 * read repeats, never the write. A read that throws ends the wait with its error.
 */
export async function readUntil<T>(
  read: () => Promise<T>,
  done: (observed: T) => boolean,
  sleep: Sleep,
  waits: Iterator<number> = readBackWaits()
): Promise<T> {
  let observed = await read();
  while (!done(observed)) {
    const wait = waits.next();
    if (wait.done) break;
    await sleep(wait.value);
    observed = await read();
  }
  return observed;
}

import { afterEach, mock } from 'bun:test';
import { runTrigger } from '../routes/commands';
import type { CommandOutput } from './command';
import { runRoute } from './cli-route';

/**
 * Admitted starts run in this process instead of a detached `trigger execute` each.
 *
 * Every CLI path that hands an admitted start to its executor goes through
 * `utils/spawn-admitted` (a run's end, a wake pass, `trigger fire` and `drain`, `hold withdraw`).
 * Importing this module replaces it: each hand-off is queued and reported as started by this
 * process, which is what production records when the spawn succeeds. The test then runs a
 * queued start through the real `trigger execute` route, so the executor's host and its own
 * run end are production code. A run that ends queues what it caused, so `settle` runs a
 * chain to its end in order, with no polling.
 *
 * A file that imports this must start with `// @archon-test-isolated`: the module mock stays
 * for the rest of the process.
 */
export interface QueuedStart {
  requestId: string;
  hostId: string;
}

const queue: QueuedStart[] = [];
let failNext: Error | undefined;

mock.module('../utils/spawn-admitted', () => ({
  spawnAdmitted: async (
    _host: unknown,
    requestId: string,
    hostId: string
  ): Promise<{ pid: number }> => {
    if (failNext) {
      const error = failNext;
      failNext = undefined;
      throw error;
    }
    queue.push({ requestId, hostId });
    return { pid: process.pid };
  },
}));

// One test's leftover starts must never run in the next.
afterEach(() => {
  queue.length = 0;
  failNext = undefined;
});

/** The starts handed off and not yet run, oldest first. */
export function queuedStarts(): readonly QueuedStart[] {
  return [...queue];
}

/** The next hand-off fails to start, as a spawn that throws does: nothing is queued. */
export function failNextHandOff(error: Error): void {
  failNext = error;
}

/**
 * Run queued starts, oldest first, each as its executor process would (`trigger execute
 * <request> --host <host>` from `cwd`), and the starts their ends queue, until none is left.
 */
export async function settle(env: NodeJS.ProcessEnv, cwd: string): Promise<CommandOutput[]> {
  const ran: CommandOutput[] = [];
  for (let start = queue.shift(); start; start = queue.shift())
    ran.push(
      await runRoute(env, cwd, runTrigger, [
        ...['trigger', 'execute', start.requestId, '--host', start.hostId],
      ])
    );
  return ran;
}

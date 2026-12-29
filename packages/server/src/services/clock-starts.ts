/** The server's part in starting clock times: the pass its tick asks for, one at a time. */
import { clockPass } from '@archon/core/workflows/clock-rules';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { getLog } from '../server-log';

/**
 * Starts the times that came on the hosts this server drains (`drained`), then asks for a drain.
 * Call it on every tick, on a `--no-wake` server too: a tick during a pass is skipped, since the
 * next one starts whatever is still owed.
 */
export function clockStarts(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  drained: readonly string[],
  requestDrain: () => void
): () => void {
  const pass = clockPass(host, hostId => drained.includes(hostId));
  let passing = false;
  return () => {
    if (passing) return;
    passing = true;
    void pass(new Date())
      .then(({ started, news }) => {
        for (const start of started) getLog().info(start, 'clock_time_started');
        for (const failure of news) getLog().error(failure, 'clock_time_not_started');
        if (started.length > 0) requestDrain();
      })
      .catch((error: unknown) => {
        getLog().error({ err: error }, 'clock_pass_failed');
      })
      .finally(() => {
        passing = false;
      });
  };
}

/**
 * Who tries again a start that waits because its preparation failed (`start_not_prepared`): whether
 * this process drains the start's host by itself and has not left the start for the installed
 * version (`leftByThisProcess`), and the records the install's wakers and servers keep. Unlike a
 * paused run (`answerContinuation`), a server tries a start again under `--no-wake` too.
 */
import { createLogger } from '@archon/paths';
import { drainCommand } from '@archon/workflows/trigger-commands';
import type { PreparationRetry } from '@archon/workflows/schemas/preparation-retry';
import { z } from 'zod';
import { eventWatcherStanding, readEventWatchers } from '../workflows/event-watchers';
import {
  drainsHere,
  installTriggerHost,
  serverDrainedHosts,
  type RecordedHostsStore,
} from '../workflows/trigger-host';
import { leftByThisProcess } from '../workflows/unprepared-start';
import { wakerStanding } from '../workflows/wake-last-pass';
import type { HostWakingDeps } from './answer-continuation';
import { installWakerCommands } from './attention-queue';

const log = createLogger('start-retrier');

/** What naming a start's retrier reads of the surface, beside the store. */
export interface StartRetrierDeps extends HostWakingDeps {
  /** Whether this process drains host `hostId` on its own ticks. A CLI drains none. */
  drainsHost(hostId: string): boolean;
}

/**
 * Who tries the start again, and the command that tries it now.
 * - `this_server`: the server that answered, on its next tick.
 * - `installed_version`: not the server that answered, whose engine an update replaced: a process
 *   on the installed version, such as this server once restarted.
 * - `running_process`: a wake watch or another server that runs now and drains the start's host.
 * - `nothing`: nothing that runs drains its host.
 * - `unknown`: the records do not say, as for a wake job, whose schedule is not known here.
 * `wakeWith` lists the commands that start a waker, when one would try it. `notBefore` is the
 * earliest time of the next try, by anyone: `command` before it does nothing for this start.
 */
export const startRetrierSchema = z.object({
  by: z.enum(['this_server', 'installed_version', 'running_process', 'nothing', 'unknown']),
  command: z.string(),
  wakeWith: z.array(z.string()).min(1).optional(),
  notBefore: z.string().optional(),
});
export type StartRetrier = z.infer<typeof startRetrierSchema>;

/** A start that was not prepared, with the reason it stores. */
export interface UnpreparedStart {
  receiptId: string;
  bindingId: string;
  hostId: string;
  error: string;
  retry: PreparationRetry | null;
}

export async function startRetrier(
  deps: StartRetrierDeps,
  store: RecordedHostsStore,
  start: UnpreparedStart
): Promise<StartRetrier> {
  const retrier = await hostRetrier(deps, store, start);
  return start.retry === null ? retrier : { ...retrier, notBefore: start.retry.at };
}

async function hostRetrier(
  deps: StartRetrierDeps,
  store: RecordedHostsStore,
  start: UnpreparedStart
): Promise<StartRetrier> {
  const { hostId } = start;
  const command = drainCommand(hostId);
  if (deps.drainsHost(hostId))
    return { by: leftByThisProcess(start) ? 'installed_version' : 'this_server', command };
  try {
    // No waker of this install would try it, so none is offered.
    if (!(await drainsHere(store, hostId))) return { by: 'nothing', command };
    if (await watcherDrains(store, hostId)) return { by: 'running_process', command };
    // Even `present` is not proof here: a server's passes write that record too, and it drains
    // only its own hosts. `watcherDrains` is what proves a drain of this one.
    const { standing } = await wakerStanding(new Date());
    const by = standing === 'absent' ? 'nothing' : 'unknown';
    return { by, command, wakeWith: await installWakerCommands(deps.hostWaking) };
  } catch (error) {
    // The host file or the wakers' records do not read, or nothing kept names the host and the
    // trigger files do not read; the start's own reason must still reach the caller.
    log.warn({ err: error as Error, hostId }, 'start_retrier.unknown');
    return { by: 'unknown', command };
  }
}

/** Whether a wake watch or a server that runs now drains `hostId`, one of this install's hosts. */
async function watcherDrains(store: RecordedHostsStore, hostId: string): Promise<boolean> {
  const kinds = (await readEventWatchers())
    .filter(({ watcher }) => eventWatcherStanding(watcher) === 'running')
    .map(({ watcher }) => watcher.kind);
  if (kinds.some(kind => kind === 'job' || kind === 'watch')) return true;
  return (
    kinds.includes('server') && serverDrainedHosts(await installTriggerHost(store)).includes(hostId)
  );
}

/** Who tries again, as a sentence of the refusal. */
export function startRetrierText({ by, command, wakeWith, notBefore }: StartRetrier): string {
  const who = {
    this_server: 'This server tries it again on its next pass',
    installed_version:
      'This server runs an older version and does not try it again; a process on the installed version does',
    running_process: 'A wake watch or server that runs on this install tries it again',
    nothing: 'Nothing that runs on this install tries it again',
    unknown: 'Whether anything tries it again is not known',
  }[by];
  const waker = wakeWith === undefined ? '' : `, or start a waker: ${wakeWith.join(', or ')}`;
  if (notBefore !== undefined)
    return `${who}, not before ${notBefore}. To try it yourself, from then on: ${command}${waker}.`;
  return `${who}. Try it now: ${command}${waker}.`;
}

/** How the loops of one `archon workflow wake` stop together. */
import { movedEngine, reportEngineChanged } from './wake-engine';
import { inputChange, wakeJobChange, type FollowedWakeJob, type WatchedInput } from './wake-job';
import { writeNdjsonLine } from '../utils/stdout';

/** What the loops of one `wake` share: whether it is stopping, and a sleep stop ends. */
export interface WakeControl {
  stopped(): boolean;
  /** Aborted once it is stopping, for a wait of a loop's own. */
  stopping: AbortSignal;
  sleep(ms: number): Promise<void>;
  /**
   * Whether the installed engine changed since the watch loaded it. Each loop checks it
   * before each pass; the first to see a change reports it once and stops all, so no pass
   * of any starts on old code.
   */
  engineMoved(): Promise<boolean>;
  /** Whether `engineMoved` has seen a change, without checking again. */
  moved(): boolean;
  /**
   * Whether the watch must stop for a file it follows: the wake job was removed or replaced,
   * or an env file or plugin it loaded changed; reported and stopped as above. The
   * job starts a new watcher on its interval, which loads them again. A watch that
   * follows no job is not restarted by anything, so it does not stop on such a change: it
   * warns once per change, naming the path, and keeps what it loaded.
   */
  watchedChanged(): Promise<boolean>;
}

/** A stop flag for every loop, sleeps that a stop ends at once, and the engine check. */
export function wakeControl(
  loaded: string | undefined,
  job: FollowedWakeJob | undefined,
  inputs: WatchedInput[],
  json: boolean
): { control: WakeControl; stop: () => void } {
  const stopping = new AbortController();
  let moved = false;
  let changed = false;
  const sleeps = new Set<() => void>();
  const stop = (): void => {
    stopping.abort();
    for (const done of [...sleeps]) done();
  };
  return {
    control: {
      engineMoved: async () => {
        if (moved) return true;
        const change = movedEngine(loaded);
        if (loaded === undefined || change === undefined) return false;
        moved = true;
        stop();
        await reportEngineChanged(loaded, change.current, job, json);
        return true;
      },
      moved: () => moved,
      watchedChanged: async () => {
        if (changed) return true;
        const input = inputChange(inputs);
        const change = job && wakeJobChange(job, input);
        if (change) {
          changed = true;
          stop();
          if (json) await writeNdjsonLine({ ok: true, action: 'wake', ...change });
          else console.log(`wake: ${change.stop} (${change.path}), stopping`);
          return true;
        }
        if (input === undefined) return false;
        // No job follows this watch to restart it. The changed input becomes the baseline
        // before any await, so the loops, which all check, warn once for this change, and
        // its next change warns again.
        inputs[inputs.findIndex(entry => entry.path === input.path)] = input;
        if (json) {
          const { stop: warning, path } = input;
          await writeNdjsonLine({ ok: true, action: 'wake', warning, path });
        } else
          console.log(
            input.stop === 'env_changed'
              ? `wake: env changed (${input.path}); runs this watch resumes keep the env it loaded at start, restart it to load the new one`
              : `wake: plugins changed (${input.path}); this watch keeps the ones it loaded at start, restart it to load the new ones`
          );
        return false;
      },
      stopped: () => stopping.signal.aborted,
      stopping: stopping.signal,
      sleep: ms =>
        new Promise<void>(resolve => {
          const done = (): void => {
            clearTimeout(timer);
            sleeps.delete(done);
            resolve();
          };
          const timer = setTimeout(done, ms);
          sleeps.add(done);
        }),
    },
    stop,
  };
}

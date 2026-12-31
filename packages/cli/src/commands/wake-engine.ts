/** The engine a `workflow wake --watch` loaded, and what it says once the install moves on. */
import {
  archonCommand,
  WAKE_SCHEDULE_INSTALL_COMMAND,
  WAKE_WATCH_ARGS,
} from '@archon/workflows/wake-schedule-commands';
import { engineFingerprint } from '@archon/paths/engine-fingerprint';
import { writeStdout } from '../utils/stdout';
import type { FollowedWakeJob, WakeWatchStop } from './wake-job';

const writeJsonLine = (value: object): Promise<void> => writeStdout(`${JSON.stringify(value)}\n`);

/**
 * A resident watcher runs every resume, and each run's terminal trigger read,
 * on the engine it loaded; record which one so it can stop once the install
 * moves on. An unreadable engine turns the check off, and says so.
 */
export async function loadedEngine(watch: boolean, json: boolean): Promise<string | undefined> {
  if (!watch) return undefined;
  const loaded = engineFingerprint();
  if (loaded !== undefined) return loaded;
  if (json) await writeJsonLine({ ok: true, action: 'wake', engine: 'unknown' });
  else console.error('wake: engine unknown; restart the watcher after updating Archon');
  return undefined;
}

/** The installed engine, when it is no longer the one this watch loaded. */
export function movedEngine(
  loaded: string | undefined
): { current: string | undefined } | undefined {
  if (loaded === undefined) return undefined;
  const current = engineFingerprint();
  return current === loaded ? undefined : { current };
}

/**
 * Said once, when the change is seen: from then on the watch starts nothing. The installed job
 * starts its own watch again (`job`); nothing Archon knows of restarts any other, so that one
 * says what stopped and what to run.
 */
export async function reportEngineChanged(
  loaded: string,
  current: string | undefined,
  job: FollowedWakeJob | undefined,
  json: boolean
): Promise<void> {
  const change = current === undefined ? `${loaded} is gone` : `${loaded} -> ${current}`;
  const message = `this watch starts no more work because Archon changed (${change}), and exits once the runs it resumed have ended; unless a supervisor of yours restarts it, run ${archonCommand(WAKE_WATCH_ARGS)} again, or ${WAKE_SCHEDULE_INSTALL_COMMAND} for a watch that restarts by itself`;
  if (json) {
    await writeJsonLine({
      ok: true,
      action: 'wake',
      restart: 'engine_changed' satisfies WakeWatchStop,
      loaded,
      current: current ?? null,
      ...(job === undefined ? { message } : {}),
    });
  } else if (job === undefined) console.error(`wake: ${message}`);
  else console.log(`wake: engine changed (${loaded} -> ${current}), exiting to restart`);
}

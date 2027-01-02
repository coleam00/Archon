/**
 * The process's watcher of the install's attention sequence (`adapters/attention-sequence-sql.ts`):
 * it turns movement of that one row into wakes for every attention waiter in this process.
 * On PostgreSQL the wake rides the workflow-event NOTIFY channel; on SQLite, and on
 * PostgreSQL when LISTEN is unavailable or drops, one cheap read of the sequence is the wake.
 * Some items open or close by the clock alone, with no write to move the sequence
 * (`attention-deadlines.ts`); the watcher also wakes at the earliest such deadline and reads it
 * again after every wake. It writes nothing, so each process wakes only its own subscribers,
 * and a deadline costs each waiter one read. It never reads the attention list. What opens or
 * closes with neither a write nor a deadline is probed by the host's observer, which advances the
 * sequence (`services/attention-observer.ts`); the process's watcher holds it while it has a
 * subscriber (`whileWatched`). `attention-wakes.ts` says which of these wakes each kind has.
 */
import { createLogger } from '@archon/paths';
import type { AttentionSignal } from '@archon/workflows/store';
import {
  ATTENTION_NOTIFY_PAYLOAD,
  WORKFLOW_EVENT_NOTIFY_CHANNEL,
  type DbNotificationListener,
  type IDatabase,
} from './adapters/types';
import { ATTENTION_SEQUENCE_READ_SQL } from './adapters/attention-sequence-sql';

/** How often the sequence is read where no NOTIFY carries the wake. */
export const ATTENTION_SEQUENCE_READ_MS = 250;

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('db.attention_sequence');
  return cachedLog;
}

/** Where the watcher reads and listens; resolved when its first subscriber arrives. */
export interface AttentionSequenceConnection {
  db: Pick<IDatabase, 'query' | 'dialect'>;
  listener: DbNotificationListener | null;
}

/** How long after a failed read of the next deadline every subscriber wakes and it is read again. */
const DEADLINE_RETRY_MS = 5000;

/** The longest delay `setTimeout` keeps; a longer one fires at once. */
export const MAX_TIMER_MS = 2_147_483_647;

/** How the watcher reads and wakes; `now` and `setTimer` are a test's to replace. */
export interface AttentionWatcherOptions {
  /** How often the sequence is read where no NOTIFY carries the wake. */
  readMs?: number;
  /** The next moment after `now`, in epoch ms, at which the list changes with no write. */
  nextDeadline?: (now: Date) => Promise<number | undefined>;
  /**
   * Started with the first subscriber, without delaying it; its stop runs after the last
   * leaves, and that subscriber's unsubscribe resolves once it has.
   */
  whileWatched?: () => () => Promise<void>;
  now?: () => number;
  /** Runs `fn` after `ms`, without keeping the process alive; returns its cancel. */
  setTimer?: (fn: () => void, ms: number) => () => void;
}

function unrefTimer(fn: () => void, ms: number): () => void {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => {
    clearTimeout(timer);
  };
}

/**
 * A watcher over the sequence. It reads or listens only while it has a subscriber, so a short
 * CLI process is not kept alive by it, and every subscriber shares one read or one LISTEN.
 */
export function createAttentionSequenceWatcher(
  connect: () => AttentionSequenceConnection,
  options: AttentionWatcherOptions = {}
): AttentionSignal {
  const {
    readMs = ATTENTION_SEQUENCE_READ_MS,
    nextDeadline,
    whileWatched,
    now = Date.now,
    setTimer = unrefTimer,
  } = options;
  const subscribers = new Set<{ onMove: () => void }>();
  let running: { ready: Promise<void>; stop: () => Promise<void> } | undefined;

  const fanOut = (): void => {
    for (const subscriber of [...subscribers]) {
      try {
        subscriber.onMove();
      } catch (err) {
        getLog().warn({ err }, 'db.attention_sequence_subscriber_failed');
      }
    }
  };

  const start = (): { ready: Promise<void>; stop: () => Promise<void> } => {
    const { db, listener } = connect();
    const stopWatched = whileWatched?.();
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unlisten: (() => void) | undefined;
    let seen: string | undefined;
    let cancelDeadline: (() => void) | undefined;
    let rearming = false;
    let rearmAgain = false;
    /** Reads still running; the stop waits for them, so none reopens a database closed after it. */
    const inFlight = new Set<Promise<void>>();
    const track = (work: Promise<void>): void => {
      inFlight.add(work);
      const done = (): void => {
        inFlight.delete(work);
      };
      work.then(done, done);
    };

    /** Arm one timer at the next deadline; calls during a read run it once more after. */
    const rearm = async (): Promise<void> => {
      if (nextDeadline === undefined) return;
      if (rearming) {
        rearmAgain = true;
        return;
      }
      rearming = true;
      try {
        do {
          rearmAgain = false;
          let deadline: number | undefined;
          let failed = false;
          try {
            deadline = await nextDeadline(new Date(now()));
          } catch (err) {
            getLog().warn({ err }, 'db.attention_deadline_read_failed');
            failed = true;
          }
          if (stopped) return;
          cancelDeadline?.();
          cancelDeadline = undefined;
          if (failed) {
            // An event stream has no timeout of its own, so only this makes up for the read. It
            // wakes too: a deadline that passes meanwhile is not the next one any more.
            cancelDeadline = setTimer(() => {
              cancelDeadline = undefined;
              moved();
            }, DEADLINE_RETRY_MS);
            continue;
          }
          if (deadline === undefined) continue;
          const at = deadline;
          cancelDeadline = setTimer(
            () => {
              cancelDeadline = undefined;
              // An early fire, or the clamp on a far deadline, only re-arms.
              if (now() >= at) moved();
              else track(rearm());
            },
            Math.min(Math.max(at - now(), 0), MAX_TIMER_MS)
          );
        } while (rearmAgain && !stopped);
      } finally {
        rearming = false;
      }
    };
    /** Wake every subscriber, then find the next deadline: a wake may have moved it. */
    const moved = (): void => {
      fanOut();
      track(rearm());
    };

    const read = async (): Promise<string | undefined> => {
      const value = (
        await db.query<{ value: string | number }>(ATTENTION_SEQUENCE_READ_SQL[db.dialect])
      ).rows[0]?.value;
      return value === undefined ? undefined : String(value);
    };
    /** Read once; with `wake`, a value that differs from the last read wakes every subscriber. */
    const observe = async (wake: boolean): Promise<void> => {
      try {
        const value = await read();
        if (stopped || value === seen) return;
        seen = value;
        if (wake) moved();
      } catch (err) {
        // A failed read wakes nothing: the next one still compares with the last value seen.
        getLog().warn({ err }, 'db.attention_sequence_read_failed');
      }
    };
    const poll = (): void => {
      if (stopped) return;
      timer = setTimeout(() => {
        const reading = observe(true);
        track(reading);
        void reading.then(poll);
      }, readMs);
      timer.unref?.();
    };
    /** Listen on the channel; false when LISTEN is not to be had. */
    const listen = async (notifier: DbNotificationListener): Promise<boolean> => {
      try {
        const unsubscribe = await notifier.listen(
          WORKFLOW_EVENT_NOTIFY_CHANNEL,
          payload => {
            if (payload === ATTENTION_NOTIFY_PAYLOAD) moved();
          },
          err => {
            // No reconnect: the sequence read takes over until the last subscriber leaves,
            // and a wake covers what the drop may have missed.
            getLog().warn({ err }, 'db.attention_sequence_listen_dropped');
            unlisten = undefined;
            if (stopped) return;
            moved();
            const reading = observe(false);
            track(reading);
            void reading.then(poll);
          }
        );
        if (stopped) unsubscribe();
        else unlisten = unsubscribe;
        return true;
      } catch (err) {
        getLog().warn({ err }, 'db.attention_sequence_listen_unavailable');
        return false;
      }
    };

    // Ready only once a later commit cannot go unseen: LISTEN is up, or the read has a value
    // to compare with; and the next deadline is armed.
    const ready = (async (): Promise<void> => {
      if (listener === null || !(await listen(listener))) {
        await observe(false);
        poll();
      }
      await rearm();
    })();
    return {
      ready,
      stop: async () => {
        stopped = true;
        clearTimeout(timer);
        cancelDeadline?.();
        unlisten?.();
        await Promise.all(inFlight);
        await stopWatched?.();
      },
    };
  };

  return async onMove => {
    const subscriber = { onMove };
    subscribers.add(subscriber);
    try {
      running ??= start();
    } catch (err) {
      subscribers.delete(subscriber);
      throw err;
    }
    await running.ready;
    return async () => {
      if (!subscribers.delete(subscriber) || subscribers.size > 0) return;
      const stopping = running;
      running = undefined;
      await stopping?.stop();
    };
  };
}

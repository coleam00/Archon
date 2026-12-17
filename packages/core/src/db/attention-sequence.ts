/**
 * The process's watcher of the install's attention sequence (`adapters/attention-sequence-sql.ts`):
 * it turns movement of that one row into wakes for every attention waiter in this process.
 * On PostgreSQL the wake rides the workflow-event NOTIFY channel; on SQLite, and on
 * PostgreSQL when LISTEN is unavailable or drops, one cheap read of the sequence is the wake.
 * It never reads the attention list.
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
// Through the namespace, so a test's mock of the module need not list every export.
import * as connection from './connection';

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

/**
 * A watcher over the sequence. It reads or listens only while it has a subscriber, so a short
 * CLI process is not kept alive by it, and every subscriber shares one read or one LISTEN.
 */
export function createAttentionSequenceWatcher(
  connect: () => AttentionSequenceConnection,
  readMs = ATTENTION_SEQUENCE_READ_MS
): AttentionSignal {
  const subscribers = new Set<{ onMove: () => void }>();
  let running: { ready: Promise<void>; stop: () => void } | undefined;

  const fanOut = (): void => {
    for (const subscriber of [...subscribers]) {
      try {
        subscriber.onMove();
      } catch (err) {
        getLog().warn({ err }, 'db.attention_sequence_subscriber_failed');
      }
    }
  };

  const start = (): { ready: Promise<void>; stop: () => void } => {
    const { db, listener } = connect();
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unlisten: (() => void) | undefined;
    let seen: string | undefined;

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
        if (wake) fanOut();
      } catch (err) {
        // A failed read wakes nothing; each waiter still reads on its own timer.
        getLog().warn({ err }, 'db.attention_sequence_read_failed');
      }
    };
    const poll = (): void => {
      if (stopped) return;
      timer = setTimeout(() => {
        void observe(true).then(poll);
      }, readMs);
      timer.unref?.();
    };
    /** Listen on the channel; false when LISTEN is not to be had. */
    const listen = async (notifier: DbNotificationListener): Promise<boolean> => {
      try {
        const unsubscribe = await notifier.listen(
          WORKFLOW_EVENT_NOTIFY_CHANNEL,
          payload => {
            if (payload === ATTENTION_NOTIFY_PAYLOAD) fanOut();
          },
          err => {
            // No reconnect: the sequence read takes over until the last subscriber leaves,
            // and a wake covers what the drop may have missed.
            getLog().warn({ err }, 'db.attention_sequence_listen_dropped');
            unlisten = undefined;
            if (stopped) return;
            fanOut();
            void observe(false).then(poll);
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
    // to compare with.
    const ready = (async (): Promise<void> => {
      if (listener !== null && (await listen(listener))) return;
      await observe(false);
      poll();
    })();
    return {
      ready,
      stop: () => {
        stopped = true;
        clearTimeout(timer);
        unlisten?.();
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
    return () => {
      if (!subscribers.delete(subscriber) || subscribers.size > 0) return;
      running?.stop();
      running = undefined;
    };
  };
}

/**
 * This process's attention signal, over the process's database. The SQL workflow store
 * hands it to every attention waiter, so a process has one watcher however many wait.
 */
export const subscribeAttention: AttentionSignal = createAttentionSequenceWatcher(() => ({
  db: connection.getDatabase(),
  listener: connection.getDbNotificationListener(),
}));

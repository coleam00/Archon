import { createLogger } from '@archon/paths';
import type { TurnMessage } from '@archon/provider-contract';
import type { AppServerConnection } from './app-server';
import type { ServerNotification } from './protocol/ServerNotification';

/** The ids of the parent thread and turn a stream observes. */
export interface TurnIds {
  threadId: string;
  turnId: string;
}

/**
 * The turn's notifications, with each turn message steered into the active turn as it
 * arrives. Codex reads a steered text at its next sampling step and never interrupts the
 * running command. With no active turn, such as background work still running after the
 * turn completed, Codex refuses it: the message is refused with Codex's own error, and no
 * new turn is started. Each source is read only when the consumer asks for more, so
 * nothing is taken off either one once the turn's stream has stopped reading.
 */
export async function* steered(
  connection: AppServerConnection,
  ids: TurnIds,
  turnMessages: AsyncIterable<TurnMessage> | undefined
): AsyncGenerator<ServerNotification> {
  for await (const next of interleaved(connection.notifications(), turnMessages)) {
    if (next.from === 'notification') yield next.value;
    else await steer(connection, ids, next.value);
  }
}

type Arrival =
  | { from: 'notification'; value: ServerNotification }
  | { from: 'message'; value: TurnMessage }
  | { from: 'notifications-end' }
  | { from: 'messages-end' }
  | { from: 'error'; error: unknown };

/** Arrivals in the order their reads settled, for one consumer. */
function arrivalQueue(): { push(arrival: Arrival): void; take(): Promise<Arrival> } {
  const queued: Arrival[] = [];
  let wake: (() => void) | undefined;
  return {
    push(arrival): void {
      queued.push(arrival);
      wake?.();
      wake = undefined;
    },
    async take(): Promise<Arrival> {
      while (true) {
        const next = queued.shift();
        if (next !== undefined) return next;
        await new Promise<void>(resolve => {
          wake = resolve;
        });
      }
    },
  };
}

/** Start one read whose single reaction queues what it produced. */
function read<T>(
  iterator: AsyncIterator<T>,
  arrivals: ReturnType<typeof arrivalQueue>,
  toArrival: (result: IteratorResult<T>) => Arrival
): void {
  void iterator.next().then(
    result => arrivals.push(toArrival(result)),
    (error: unknown) => arrivals.push({ from: 'error', error })
  );
}

/**
 * Both sources in arrival order, until the notifications end. Each read gets exactly one
 * reaction, attached when it starts, so a session that streams many notifications while
 * no message arrives does not pile reactions onto the one pending message read.
 */
async function* interleaved(
  notifications: AsyncIterator<ServerNotification>,
  turnMessages: AsyncIterable<TurnMessage> | undefined
): AsyncGenerator<Extract<Arrival, { value: unknown }>> {
  let messages = turnMessages?.[Symbol.asyncIterator]();
  const arrivals = arrivalQueue();
  let readingNotification = false;
  let readingMessage = false;
  while (true) {
    if (!readingNotification) {
      readingNotification = true;
      read(notifications, arrivals, r =>
        r.done === true ? { from: 'notifications-end' } : { from: 'notification', value: r.value }
      );
    }
    if (messages && !readingMessage) {
      readingMessage = true;
      read(messages, arrivals, r =>
        r.done === true ? { from: 'messages-end' } : { from: 'message', value: r.value }
      );
    }
    const next = await arrivals.take();
    switch (next.from) {
      case 'error':
        throw next.error;
      case 'notifications-end':
        return;
      case 'messages-end':
        readingMessage = false;
        messages = undefined;
        break;
      case 'message':
        readingMessage = false;
        yield next;
        break;
      case 'notification':
        readingNotification = false;
        yield next;
        break;
    }
  }
}

async function steer(
  connection: AppServerConnection,
  ids: TurnIds,
  message: TurnMessage
): Promise<void> {
  try {
    await connection.request('turn/steer', {
      threadId: ids.threadId,
      expectedTurnId: ids.turnId,
      input: [{ type: 'text', text: message.text, text_elements: [] }],
    });
    message.delivered();
  } catch (error) {
    createLogger('provider.codex').warn(
      { err: error, turnId: ids.turnId },
      'codex.turn_message_refused'
    );
    message.refused(error instanceof Error ? error.message : String(error));
  }
}

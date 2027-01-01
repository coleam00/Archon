/**
 * One `turnMessages` text, with the report of what became of it. The provider calls
 * `delivered` once its runtime has the text, or `refused` with the runtime's own error.
 * The first report counts; later ones do nothing. Delivered says the session was handed
 * the text, never that the agent read or followed it.
 */
export interface TurnMessage {
  readonly text: string;
  delivered(): void;
  refused(error: string): void;
}

/**
 * What became of a text. `unconfirmed`: the turn ended before the provider said it took the
 * text, or the provider never says.
 */
export type TurnMessageOutcome =
  { outcome: 'delivered' } | { outcome: 'refused'; error: string } | { outcome: 'unconfirmed' };

/**
 * A buffered, closable source of `turnMessages`. The engine writes the texts it or an
 * operator sends a live session; the plugin server writes the texts it receives over the
 * wire. Closing drops what is still buffered and ends iteration.
 */
export interface TurnMessageQueue extends AsyncIterable<TurnMessage> {
  /** The text's outcome, settled at the latest by `close`; undefined when the queue is closed. */
  push(text: string): Promise<TurnMessageOutcome> | undefined;
  close(): void;
}

/**
 * What a text that asks an agent for one more reply must tell it: the engine takes the last
 * answer of a session as the node's result, so a short reply after the full answer replaces it.
 */
export const LAST_ANSWER_RULE =
  "The last answer you give becomes this node's result and replaces any earlier one, even if it is only a short reply. When you are done, give your full answer again.";

export function createTurnMessageQueue(): TurnMessageQueue {
  const buffered: TurnMessage[] = [];
  const unsettled = new Set<(outcome: TurnMessageOutcome) => void>();
  let closed = false;
  let wake: (() => void) | undefined;
  const signal = (): void => {
    wake?.();
    wake = undefined;
  };
  return {
    push(text): Promise<TurnMessageOutcome> | undefined {
      if (closed) return undefined;
      const { promise, resolve } = Promise.withResolvers<TurnMessageOutcome>();
      const settle = (outcome: TurnMessageOutcome): void => {
        unsettled.delete(settle);
        resolve(outcome);
      };
      unsettled.add(settle);
      buffered.push({
        text,
        delivered: () => {
          settle({ outcome: 'delivered' });
        },
        refused: error => {
          settle({ outcome: 'refused', error });
        },
      });
      signal();
      return promise;
    },
    close(): void {
      closed = true;
      // A text whose outcome is settled here must not reach the session afterwards.
      buffered.length = 0;
      for (const settle of [...unsettled]) settle({ outcome: 'unconfirmed' });
      signal();
    },
    async *[Symbol.asyncIterator](): AsyncGenerator<TurnMessage> {
      while (true) {
        const next = buffered.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        if (closed) return;
        await new Promise<void>(resolve => {
          wake = resolve;
        });
      }
    },
  };
}

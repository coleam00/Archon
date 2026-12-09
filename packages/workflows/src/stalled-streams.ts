/**
 * The stalls of a running run, one per stream with overdue calls: the unit the attention
 * queue lists as one item and a notification announces once.
 */
import type { RunAttention } from './schemas/run-attention';

export type StalledAttention = Extract<RunAttention, { kind: 'stalled_tool_calls' }>;

export interface StalledStream {
  streamId: string;
  nodeId: string;
  provider: string;
  /** When the first of the listed calls was raised. */
  raisedAt: string;
  /** The last progress any listed call reported. */
  quietSince: string;
  calls: StalledAttention['calls'];
}

const earlier = (a: string, b: string): string => (Date.parse(b) < Date.parse(a) ? b : a);
const later = (a: string, b: string): string => (Date.parse(b) > Date.parse(a) ? b : a);

export function stalledStreams(attention: StalledAttention): StalledStream[] {
  const streams = new Map<string, StalledStream>();
  for (const call of attention.calls) {
    const { streamId, nodeId, provider, raisedAt, lastProgressAt } = call;
    const stream = streams.get(streamId);
    streams.set(
      streamId,
      stream === undefined
        ? { streamId, nodeId, provider, raisedAt, quietSince: lastProgressAt, calls: [call] }
        : {
            ...stream,
            raisedAt: earlier(stream.raisedAt, raisedAt),
            quietSince: later(stream.quietSince, lastProgressAt),
            calls: [...stream.calls, call],
          }
    );
  }
  return [...streams.values()];
}

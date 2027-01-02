/**
 * The rules a process that watches events starts by itself, those with `clock` and those with
 * `attention`. The server and the wake each run one of these: `tick` every few seconds reads the
 * files once, starts the clock times that came and says which attention rules to follow, and their
 * attention loop waits on `attention.due`.
 */
import type { AttentionSignal } from '@archon/workflows/store';
import { type AttentionRules, attentionRules } from './attention-rules';
import { type ClockStart, failureNews, type RulePass, startOwedClockTimes } from './clock-pass';
import type { WorkflowHost } from './host-store';
import { getTriggersPath, readWatchedBindings } from './trigger-files';

export interface WatchedRules {
  tick(now: Date): Promise<RulePass<ClockStart>>;
  attention: AttentionRules;
}

/** `drains` says which hosts the caller drains; `signal` is as `attentionRules` takes it. */
export async function watchedRules(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  drains: (hostId: string) => boolean,
  signal: AttentionSignal | undefined
): Promise<WatchedRules> {
  const attention = await attentionRules(host, drains, signal);
  const news = failureNews();
  return {
    tick: async now => {
      const read = await readWatchedBindings(getTriggersPath());
      attention.follow(read.attention);
      const pass = await startOwedClockTimes(host, drains, read.clock, now);
      return { ...pass, news: news(pass.failures) };
    },
    attention,
  };
}

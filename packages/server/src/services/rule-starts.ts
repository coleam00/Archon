/** The server's part in starting clock and attention rules (`watched-rules`). */
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { watchedRules } from '@archon/core/workflows/watched-rules';
import { getLog } from '../server-log';

export interface RuleStarts {
  /**
   * Start the clock times that came and read which attention rules there are. Call it on every
   * tick, on a `--no-wake` server too: a tick during another is skipped, since the next one starts
   * whatever is still owed.
   */
  tick(): void;
  /** End the attention loop, after the look it is in. */
  stop(): Promise<void>;
}

/** Starts the rules on the hosts this server drains (`drained`), then asks for a drain. */
export async function ruleStarts(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  drained: readonly string[],
  requestDrain: () => void
): Promise<RuleStarts> {
  const rules = await watchedRules(
    host,
    hostId => drained.includes(hostId),
    host.deps.store.subscribeAttention
  );
  const stopping = new AbortController();
  let ticking = false;

  const followAttention = async (): Promise<void> => {
    for (;;) {
      await rules.attention.due(stopping.signal);
      if (stopping.signal.aborted) return;
      const { started, news } = await rules.attention.look();
      for (const start of started) getLog().info(start, 'attention_rule_started');
      for (const failure of news) getLog().error(failure, 'attention_rule_not_started');
      if (started.length > 0) requestDrain();
    }
  };
  const following = followAttention()
    .then(() => rules.attention.stop())
    .catch((error: unknown) => {
      getLog().error({ err: error }, 'attention_rules_failed');
    });

  return {
    tick: () => {
      if (ticking) return;
      ticking = true;
      void rules
        .tick(new Date())
        .then(({ started, news }) => {
          for (const start of started) getLog().info(start, 'clock_time_started');
          for (const failure of news) getLog().error(failure, 'clock_time_not_started');
          if (started.length > 0) requestDrain();
        })
        .catch((error: unknown) => {
          getLog().error({ err: error }, 'rule_tick_failed');
        })
        .finally(() => {
          ticking = false;
        });
    },
    stop: async () => {
      stopping.abort();
      await following;
    },
  };
}

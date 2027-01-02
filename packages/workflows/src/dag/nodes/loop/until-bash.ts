import type { TemplateSources } from '../../references';
import { runUntilBash } from '../../until-bash';
import type { LoopResult, LoopRun } from './loop-state';

/** The loop's until_bash for one iteration; a cancelled run fails the loop. */
export async function loopUntilBash(
  run: LoopRun,
  iteration: number,
  check: { references: TemplateSources; loopPrevOutput: string }
): Promise<boolean | { failed: LoopResult }> {
  const outcome = await runUntilBash(run.ctx, run.node, {
    script: run.node.loop.until_bash,
    iteration,
    ...check,
    execution: run.execution,
  });
  if (outcome.kind !== 'cancelled') return outcome.kind === 'completed';
  return {
    failed: {
      state: 'failed',
      output: '',
      error: outcome.message,
      failureKind: 'cancelled',
      ...run.progress.usage,
      loopIterations: run.progress.lastStartedIteration,
    },
  };
}

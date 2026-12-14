import type { TemplateSources } from '../../references';
import { runUntilBash } from '../../until-bash';
import type { LoopGroupBodyResult, LoopGroupRun } from './loop-group-state';

/** The group's until_bash for one iteration; a cancelled run fails the group. */
export async function groupUntilBash(
  run: LoopGroupRun,
  untilBash: string,
  iteration: number,
  check: { references: TemplateSources; loopUserInput: string; loopPrevOutput: string }
): Promise<boolean | { failed: LoopGroupBodyResult }> {
  const outcome = await runUntilBash(run.ctx, run.node, {
    script: untilBash,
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

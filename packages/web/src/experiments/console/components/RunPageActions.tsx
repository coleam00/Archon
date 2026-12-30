import type { ReactElement } from 'react';
import { CardResults, useKeptResults, type ActedCard } from '../lib/action-results';
import type { Run, RunsAttention, StuckRun } from '../primitives/run';
import * as skill from '../skills';
import { useEntity } from '../store/cache';
import { K } from '../store/keys';
import { ClosedCardResults } from './ClosedCardResults';
import { RunActionBar } from './RunActionBar';
import { StuckRunActions } from './StuckRunActions';

/**
 * The actions at the foot of a run's page: its action bar, or, for a run nothing moves, what
 * does. An action that moves the run swaps one for the other, so the page holds its result as
 * Needs you does for a closed card. Key it by run: a result must not show on the next run opened.
 */
export function RunPageActions({
  run,
  stuck,
}: {
  run: Run;
  stuck: StuckRun | undefined;
}): ReactElement {
  // The list `stuck` comes from (`useStuckRun`); when it was read says which bar it speaks for.
  const { data: attention } = useEntity<RunsAttention>(K.railAttention, () =>
    skill.listRunsNeedingAttention()
  );
  const bar: ActedCard = { key: stuck === undefined ? 'bar' : 'stuck', projectName: null };
  const { closed, keep, dismiss } = useKeptResults(new Set([bar.key]), attention?.askedAt);
  return (
    <>
      <ClosedCardResults
        results={closed}
        showProject={false}
        onDismiss={dismiss}
        className="mx-7.5 mb-3"
      />
      <CardResults card={bar} keep={keep}>
        {stuck === undefined ? (
          <RunActionBar run={run} />
        ) : (
          <div className="sticky bottom-0 border-t border-border bg-surface px-7.5 py-3.5">
            <StuckRunActions stuck={stuck} />
          </div>
        )}
      </CardResults>
    </>
  );
}

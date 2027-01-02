/**
 * What each change makes stale, so an operator's action and the live streams refresh the same
 * things. The dashboard stream passes its throttled `refresh`; everything else refreshes at once.
 */
import { invalidate } from '../store/cache';
import { K } from '../store/keys';

type Refresh = (key: string) => void;

/** Something started or stopped waiting on the operator, which also moves its item on a board. */
export function attentionChanged(refresh: Refresh = invalidate): void {
  refresh(K.attention);
  refresh('board');
}

/**
 * A node of the run, or a loop's iteration, moved: that opens or closes nothing that waits, so the
 * attention lists stay.
 */
export function runProgressed(runId: string, refresh: Refresh): void {
  refresh('runs');
  // Node outputs record metrics.
  refresh('metrics');
  refresh(K.run(runId));
}

/** A start or a run row may have changed (`starts_changed`), and the cue does not say which. */
export function startsChanged(refresh: Refresh): void {
  refresh('runs');
}

/** The run started, paused or ended, or an operator acted on it. */
export function runChanged(runId: string, refresh: Refresh = invalidate): void {
  runProgressed(runId, refresh);
  attentionChanged(refresh);
}

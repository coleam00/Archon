import { useEffect, useState } from 'react';
import type { Run } from '../primitives/run';
import { hasStalledToolCalls } from './run-status';

/**
 * The current time, re-read every `intervalMs` so a relative label keeps moving.
 * `null` stops the timer; the sample then changes only when the view re-renders.
 */
export function useNow(intervalMs: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (intervalMs === null) return;
    const timer = setInterval(() => {
      setNow(Date.now());
    }, intervalMs);
    return (): void => {
      clearInterval(timer);
    };
  }, [intervalMs]);
  return now;
}

/**
 * The one clock for a view that shows a run's status label and its stalled tool calls.
 * Whether a stall is informational depends on the time since the run's last activity, so
 * the view passes this sample to both. It ticks every second while stall rows are shown,
 * whatever the owner's state, and every `idleMs` otherwise (`null`: not at all).
 */
export function useStallClock(
  run: Pick<Run, 'status' | 'toolCallAttention'>,
  idleMs: number | null
): number {
  return useNow(hasStalledToolCalls(run) ? 1000 : idleMs);
}

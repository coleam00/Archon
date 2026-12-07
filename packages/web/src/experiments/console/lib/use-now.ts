import { useEffect, useState } from 'react';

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

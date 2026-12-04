import { useEffect, useState } from 'react';
import type { Run } from '../primitives/run';

/** Re-evaluate time-based stall labels even when no workflow event arrives. */
export function useToolCallAttentionTick(run: Pick<Run, 'status' | 'toolCallAttention'>): void {
  const [, tick] = useState(0);
  const active = run.status === 'running' && (run.toolCallAttention?.length ?? 0) > 0;
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => tick(value => value + 1), 1000);
    return (): void => clearInterval(timer);
  }, [active]);
}

/**
 * When a source's rung reads are due. A verified delivery rings a stored bell for each thing
 * it says may have changed; this holds, for one observer, which bells it has heard and which
 * reads it still owes. Every time here is the caller's `now`, never the time a bell was rung,
 * so the clocks of the process that rings and the one that observes need not agree.
 */
import type { SourceChange } from '@archon/workflows/webhook-source-plugin';

/** A stored bell. `ringId` is new each time it is rung, so a bell heard before is told apart. */
export interface SourceBell {
  sourceInstanceId: string;
  change: SourceChange;
  ringId: string;
}

/** The stored bells, which reach every process that observes. */
export interface SourceBellStore {
  ring(sourceInstanceId: string, changes: readonly SourceChange[]): Promise<void>;
  /** The bells rung lately for these sources. Reading claims nothing: each observer hears all. */
  recent(sourceInstanceIds: readonly string[]): Promise<readonly SourceBell[]>;
}

/** How long a rung read waits for more deliveries about the same thing, so a burst is one read. */
export const BELL_WINDOW_MS = 2_000;

/**
 * How long after a rung read it is made once more: the forge can answer a read before it
 * shows the change it has just delivered.
 */
export const BELL_FOLLOW_UP_MS = 3_000;

interface OwedRead {
  change: SourceChange;
  dueAt: number;
  followUp: boolean;
}

export interface Doorbell {
  /** Owe a read for each bell not heard before. `bells` is every recent one. */
  hear(bells: readonly SourceBell[], now: Date): void;
  /** Whether a read is due for the source. */
  due(sourceInstanceId: string, now: Date): boolean;
  /** Remove and return the reads that are due; with `all`, also those still in their window. */
  take(sourceInstanceId: string, now: Date, all: boolean): OwedRead[];
  /** Owe `reads`, just made, once more, unless they were follow-ups or their bell rang again. */
  followUp(sourceInstanceId: string, reads: readonly OwedRead[], now: Date): void;
}

export function createDoorbell(): Doorbell {
  let heard = new Map<string, string>();
  const owed = new Map<string, Map<string, OwedRead>>();
  const owedBy = (sourceInstanceId: string): Map<string, OwedRead> => {
    const reads = owed.get(sourceInstanceId) ?? new Map<string, OwedRead>();
    owed.set(sourceInstanceId, reads);
    return reads;
  };
  return {
    hear(bells, now) {
      // Only what is still stored is remembered, so this grows no further than the store.
      const recent = new Map<string, string>();
      for (const { sourceInstanceId, change, ringId } of bells) {
        const key = JSON.stringify(change);
        const bell = JSON.stringify([sourceInstanceId, key]);
        recent.set(bell, ringId);
        if (heard.get(bell) === ringId) continue;
        const reads = owedBy(sourceInstanceId);
        // A read already owed keeps its time, so a steady burst cannot put it off.
        if (reads.get(key)?.followUp === false) continue;
        reads.set(key, { change, dueAt: now.getTime() + BELL_WINDOW_MS, followUp: false });
      }
      heard = recent;
    },
    due: (sourceInstanceId, now) =>
      [...(owed.get(sourceInstanceId)?.values() ?? [])].some(read => read.dueAt <= now.getTime()),
    take(sourceInstanceId, now, all) {
      const reads = owedBy(sourceInstanceId);
      const taken: OwedRead[] = [];
      for (const [key, read] of reads) {
        if (!all && read.dueAt > now.getTime()) continue;
        reads.delete(key);
        taken.push(read);
      }
      return taken;
    },
    followUp(sourceInstanceId, reads, now) {
      const pending = owedBy(sourceInstanceId);
      for (const { change, followUp } of reads) {
        const key = JSON.stringify(change);
        if (followUp || pending.has(key)) continue;
        pending.set(key, { change, dueAt: now.getTime() + BELL_FOLLOW_UP_MS, followUp: true });
      }
    },
  };
}

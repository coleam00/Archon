/**
 * When the attention watch last read everything, on a clock that waits for no read: a read
 * that never returns must be noticed as well as one that fails.
 */

/** Checks in a row without progress before a watch says that it cannot read. */
const CHECKS_BEFORE_LOSS = 4;

export interface AttentionReadClock {
  /** Part of a read was done: the snapshot, or one delivery on the way to the head. */
  progressed(): void;
  /**
   * Run `read`, which reads the rest once the tail is at the head. When it finishes after a
   * reported loss, `onRecovered` tells the reader, again next time if it rejects.
   */
  catchUp(read: () => Promise<void>, onRecovered: () => Promise<void>): Promise<void>;
  stop(): void;
}

/**
 * Start the clock. `onLost` is called once per loss, `CHECKS_BEFORE_LOSS` checks after the last
 * progress. It counts checks and compares no times, because a process that was suspended gets
 * one late check, not one per missed interval: a laptop that wakes up reports no false loss.
 */
export function startAttentionReadClock(options: {
  checkIntervalMs: number;
  /** While true no check counts: a reader slow to take a line is not a store that cannot be read. */
  isPaused: () => boolean;
  onLost: (checksWithoutProgressMs: number) => void;
}): AttentionReadClock {
  let checks = 0;
  let lost = false;
  // Deliveries go on while the reads at the head fail, so then they are no progress.
  let headUnread = false;
  const timer = setInterval(() => {
    if (lost || options.isPaused()) return;
    checks += 1;
    if (checks < CHECKS_BEFORE_LOSS) return;
    lost = true;
    options.onLost(checks * options.checkIntervalMs);
  }, options.checkIntervalMs);
  return {
    progressed: () => {
      if (!headUnread) checks = 0;
    },
    catchUp: async (read, onRecovered) => {
      headUnread = true;
      await read();
      headUnread = false;
      checks = 0;
      if (!lost) return;
      await onRecovered();
      lost = false;
    },
    stop: () => clearInterval(timer),
  };
}

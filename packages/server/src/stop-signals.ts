/** How long after a stop signal another one is taken for the same request. */
const REPEATED_SIGNAL_MS = 1_000;

/**
 * Run `shutdown` on the first SIGINT or SIGTERM. One Ctrl-C reaches the server more than once, from
 * the terminal and from each script runner above it, so a repeat right after the first is ignored.
 * A later one, for a shutdown that hangs, exits at once.
 */
export function onStopSignal(shutdown: () => void): void {
  let stoppingSince: number | undefined;
  const stop = (): void => {
    if (stoppingSince === undefined) {
      stoppingSince = performance.now();
      shutdown();
    } else if (performance.now() - stoppingSince >= REPEATED_SIGNAL_MS) process.exit(1);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

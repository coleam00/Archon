/**
 * The bounds on engine git calls. `execFileAsync` applies {@link GIT_TIMEOUT_MS} to any git
 * call that names none; a call that needs longer names its own bound.
 */

/**
 * The bound on a git call that names none. Such calls are local ref, config and object reads
 * (rev-parse, remote, merge-base, log, worktree list): one still running after a minute is
 * stuck, not slow. A call that walks a whole tree names a longer bound.
 */
export const GIT_TIMEOUT_MS = 60_000;

/**
 * The bound on a fetch that names none. A fetch moves network data that grows with the gap
 * since the last fetch and with link speed, so it gets five minutes, the bound worktree
 * fetches and cleanup's fetch already ran under (#1029, #1119).
 */
export const GIT_FETCH_TIMEOUT_MS = 5 * 60_000;

/**
 * The bound on a clone. A clone moves the whole history, more than any fetch, so its bound
 * is at least the fetch bound: a healthy 1 GB clone at 50 Mbit/s takes about 3 minutes.
 */
export const GIT_CLONE_TIMEOUT_MS = 10 * 60_000;

/**
 * The bounds on engine git calls. `execFileAsync` applies {@link GIT_TIMEOUT_MS} to any git
 * call that names none; a call that needs longer names its own bound.
 */

/**
 * The bound on a git call that names none. It suits a local ref, config or object read
 * (rev-parse, remote, merge-base, log, worktree list): one still running after a minute is
 * stuck, not slow. A call that walks or writes the whole tree, or runs checkout hooks, names
 * {@link GIT_TREE_TIMEOUT_MS} instead.
 */
export const GIT_TIMEOUT_MS = 60_000;

/**
 * The bound on git work that walks or writes the whole tree (status, ls-files, archive) or
 * runs checkout hooks (worktree add and remove). It grows with the checkout's size, and a
 * post-checkout hook may lint or install: five minutes is generous for that while still
 * catching a genuine hang. The same bound isolation gives its worktree operations (#1029,
 * #1119).
 */
export const GIT_TREE_TIMEOUT_MS = 5 * 60_000;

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

/**
 * The bounds on engine git calls. `execFileAsync` applies {@link GIT_TIMEOUT_MS} to any git
 * call that names none; a call that needs longer names its own bound.
 */

/**
 * The bound on a git call that names none. It suits a local ref, config or object read
 * (rev-parse, remote, merge-base, log): one still running after a minute is
 * stuck, not slow. A call that walks or writes the whole tree, or runs checkout hooks, names
 * {@link GIT_TREE_TIMEOUT_MS} instead.
 */
export const GIT_TIMEOUT_MS = 60_000;

/**
 * The bound on git work that walks or writes the whole tree (status, ls-files, archive) or
 * runs checkout hooks: worktree create, checkout, remove and branch-delete, in isolation and
 * in exec-code fixtures. It grows with the checkout's size, and a post-checkout hook may lint
 * or install: five minutes is generous for that while still catching a genuine hang, such as
 * a credential prompt with no terminal (#1029, #1119).
 */
export const GIT_TREE_TIMEOUT_MS = 5 * 60_000;

/**
 * The bound on a fetch that names none, and on `pushCommit`'s push. Either moves network data
 * that grows with the gap to the remote and with link speed, so it gets five minutes, the bound
 * worktree fetches and cleanup's fetch already ran under (#1029, #1119).
 */
export const GIT_FETCH_TIMEOUT_MS = 5 * 60_000;

/**
 * The bound on a clone. A clone moves the whole history, more than any fetch, so its bound
 * is at least the fetch bound: a healthy 1 GB clone at 50 Mbit/s takes about 3 minutes.
 */
export const GIT_CLONE_TIMEOUT_MS = 10 * 60_000;

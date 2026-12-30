/**
 * One deadline per engine git call. The credential-helper probe, the command and the
 * inspection of its failure all run before it, so a call ends within its bound however many
 * git processes it takes.
 */
import { type GitRunOptions, toGitFailure } from './git-failure';
import { GIT_TIMEOUT_MS } from './git-timeouts';

export interface GitDeadline {
  /** The bound the caller named, or the default; a timeout message reports this. */
  bound: number;
  /** When the call ends, on the monotonic `performance.now()` clock. */
  at: number;
}

/**
 * The deadline for a git call that starts now, bounded by `timeout` or {@link GIT_TIMEOUT_MS}
 * when it names none. A bound that is not a finite number above 0 is a caller's mistake, not
 * a request for no bound: Node runs `timeout: 0` forever, so it throws.
 */
export function gitDeadline(timeout?: number): GitDeadline {
  const bound = timeout ?? GIT_TIMEOUT_MS;
  if (!Number.isFinite(bound) || bound <= 0)
    throw new RangeError(
      `A git call's timeout must be a finite number of ms above 0, not ${bound}`
    );
  return { bound, at: performance.now() + bound };
}

/**
 * The ms left before `deadline` for the git process `args` about to start. With none left the
 * process does not start: the call fails as the timeout it would have become.
 */
export async function timeLeft(
  deadline: GitDeadline,
  args: readonly string[],
  options: GitRunOptions
): Promise<number> {
  const left = Math.floor(deadline.at - performance.now());
  if (left > 0) return left;
  const cause = Object.assign(new Error(`Command failed: git ${args.join(' ')}`), {
    killed: true,
    code: null,
  });
  throw await toGitFailure(cause, args, { ...options, timeout: deadline.bound }, deadline);
}

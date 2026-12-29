/**
 * How the wake pass a followed `workflow run` starts for its due run (`settlesFollow`) is told
 * from a one-shot wake a cron or a person runs. A one-shot wake is recorded as a waker that may
 * come again; the follower's pass is not, since only its follower would start another, and that
 * ends with its run.
 */
const FOLLOW_WAKE_ENV = 'ARCHON_FOLLOW_WAKE';

/** What the follower adds to the environment of the pass it starts. */
export const followWakeEnv: Readonly<Record<string, string>> = { [FOLLOW_WAKE_ENV]: '1' };

/**
 * Whether a follower started this process. Taken out of the environment, so no run the pass
 * resumes, nor a wake such a run starts, inherits it.
 */
export function takeFollowWake(): boolean {
  const started = process.env[FOLLOW_WAKE_ENV] === '1';
  delete process.env[FOLLOW_WAKE_ENV];
  return started;
}

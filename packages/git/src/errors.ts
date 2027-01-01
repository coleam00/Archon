import type { BranchName } from './types';

export type GitFailureKind =
  | 'coverage_fetch'
  | 'coverage_ancestry'
  | 'timeout'
  | 'unclassified'
  | 'not_repository'
  | 'adoption_refused'
  | 'different_clone'
  | 'ownership_unverified'
  | 'default_branch_missing'
  | 'stale_pack_table';

export class GitFailure extends Error {
  readonly code?: string | number;
  readonly stderr?: string;
  readonly stdout?: string;
  readonly killed?: boolean;
  readonly signal?: string;

  constructor(
    readonly kind: GitFailureKind,
    message: string,
    cause?: unknown
  ) {
    super(gitFailureMessage(message, cause), { cause });
    this.name = 'GitFailure';
    Object.assign(this, gitFailureEvidence(cause));
  }
}

/**
 * Git asked the remote and could not read it, as opposed to a local failure or a remote that
 * answered. It says nothing about why: refused credentials, an outage and a wrong address
 * read alike.
 */
export class RemoteUnreadableError extends GitFailure {
  constructor(...args: ConstructorParameters<typeof GitFailure>) {
    super(...args);
    this.name = 'RemoteUnreadableError';
  }
}

/** Git refused to fast-forward a checkout to `target`, which holds the fetched `branch`. */
export class CheckoutNotMovedError extends Error {
  constructor(
    readonly branch: BranchName,
    target: string,
    cause: unknown
  ) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`Fast-forward to ${target} failed: ${reason}`, { cause });
    this.name = 'CheckoutNotMovedError';
  }
}

/** `message` with the cause's exit code and stderr, each only when it is not already there. */
function gitFailureMessage(message: string, cause: unknown): string {
  const { code, stderr } = gitFailureEvidence(cause);
  const exit = typeof code === 'number' ? ` (exit code ${code})` : '';
  const said = stderr?.trim();
  return `${message}${message.includes(exit) ? '' : exit}${said && !message.includes(said) ? `\n${stderr}` : ''}`;
}

function gitFailureEvidence(
  cause: unknown
): Pick<GitFailure, 'code' | 'stderr' | 'stdout' | 'killed' | 'signal'> {
  if (!(cause instanceof Error)) return {};
  return {
    ...('code' in cause && (typeof cause.code === 'string' || typeof cause.code === 'number')
      ? { code: cause.code }
      : {}),
    ...('stderr' in cause && typeof cause.stderr === 'string' ? { stderr: cause.stderr } : {}),
    ...('stdout' in cause && typeof cause.stdout === 'string' ? { stdout: cause.stdout } : {}),
    ...('killed' in cause && typeof cause.killed === 'boolean' ? { killed: cause.killed } : {}),
    ...('signal' in cause && typeof cause.signal === 'string' ? { signal: cause.signal } : {}),
  };
}

/**
 * Whether git exited with one of `codes` for a reason nobody has classified: a missing
 * repository is an answer, not a wait. A caller's own runner may fail with a plain error;
 * `docker exec` passes git's exit code through and uses others for its own failures.
 */
export function exitedUnclassified(error: unknown, codes: readonly number[]): boolean {
  if (error instanceof GitFailure && error.kind !== 'unclassified') return false;
  return (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'number' &&
    codes.includes(error.code)
  );
}

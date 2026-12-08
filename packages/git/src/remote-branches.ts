import { GitFailure } from './errors';
import { execFileAsync } from './exec';
import { gitCredentialOptions, maskGitText } from './credentials';
import { validateCloneUrl, type CloneCredentials } from './repo';
import { toBranchName, type BranchName, type RepoPath } from './types';

export type RemoteBranchTarget =
  /** `env` is what the remote read authenticates with; this process's env when unset. */
  | { kind: 'local'; repoPath: RepoPath; remote: string; env?: NodeJS.ProcessEnv }
  | { kind: 'url'; url: string; credentials?: CloneCredentials };
/** The remote could not be read. `failure` is kept for a local target, as a cause to rethrow with. */
export interface RemoteUnavailable {
  status: 'unavailable';
  evidence: string;
  failure?: Error;
}
export type RemoteDefaultBranch =
  | { status: 'available'; defaultBranch: BranchName | null }
  | RemoteUnavailable;
export type RemoteBranchPresence = { status: 'available'; exists: boolean } | RemoteUnavailable;

export class ConfiguredBaseBranchNotFoundError extends Error {
  constructor(branch: string, remote: string) {
    super(
      `Configured base branch '${branch}' not found on remote '${remote}'. ` +
        'Either create the branch, update worktree.baseBranch in .archon/config.yaml, ' +
        'or remove the setting to use the auto-detected default branch.'
    );
    this.name = 'ConfiguredBaseBranchNotFoundError';
  }
}

export class InvalidBaseBranchError extends Error {
  constructor(branch: string) {
    super(`Invalid base branch '${branch}'`);
    this.name = 'InvalidBaseBranchError';
  }
}

export async function validateBranchName(branch: string): Promise<void> {
  if (!branch.trim() || branch !== branch.trim() || branch.startsWith('-'))
    throw new InvalidBaseBranchError(branch);
  try {
    const { stdout } = await execFileAsync('git', ['check-ref-format', '--branch', branch], {
      timeout: 10000,
    });
    if (stdout.trim() !== branch) throw new InvalidBaseBranchError(branch);
  } catch (error) {
    const err = error as Error & { code?: string | number };
    if (err.code === 128 || err.code === 1) throw new InvalidBaseBranchError(branch);
    throw error;
  }
}

/** How long one remote read may take before git is stopped and the remote reported unreadable. */
const REMOTE_READ_TIMEOUT_MS = 10_000;

/** The default branch the remote advertises, without fetching or using cached remote HEAD. */
export async function inspectRemoteDefaultBranch(
  target: RemoteBranchTarget
): Promise<RemoteDefaultBranch> {
  const read = await lsRemote(target, source => ['--symref', '--quiet', '--', source, 'HEAD']);
  if (read.status === 'unavailable') return read;
  let head: string | null = null;
  let hasHeadCommit = false;
  for (const line of read.stdout.split('\n')) {
    const [value, ref] = line.split('\t');
    if (ref !== 'HEAD') continue;
    if (value.startsWith('ref: refs/heads/')) head = value.slice('ref: refs/heads/'.length);
    else if (COMMIT.test(value)) hasHeadCommit = true;
  }
  return {
    status: 'available',
    defaultBranch: head && hasHeadCommit ? toBranchName(head) : null,
  };
}

/**
 * Whether the remote has branch `name`, asking it for that one ref only. The name is
 * validated first, so it cannot become an option or a glob. A pattern matches the tail
 * of a ref (`refs/heads/foo` also returns `refs/heads/x/refs/heads/foo`), so only an
 * exact match counts.
 */
export async function inspectRemoteBranch(
  target: RemoteBranchTarget,
  name: string
): Promise<RemoteBranchPresence> {
  await validateBranchName(name);
  const ref = `refs/heads/${name}`;
  const read = await lsRemote(target, source => ['--quiet', '--', source, ref]);
  if (read.status === 'unavailable') return read;
  const exists = read.stdout.split('\n').some(line => {
    const [value, advertised] = line.split('\t');
    return advertised === ref && COMMIT.test(value);
  });
  return { status: 'available', exists };
}

const COMMIT = /^[0-9a-f]+$/;

/**
 * Run `git ls-remote` against `target`. A remote that git could not read (a non-zero exit, or
 * git stopped by the time limit) is `unavailable` with evidence built from the failure's
 * fields; a local or spawn failure is thrown, since no remote was asked.
 */
async function lsRemote(
  target: RemoteBranchTarget,
  lsArgs: (source: string) => string[]
): Promise<{ status: 'read'; stdout: string } | RemoteUnavailable> {
  const { prefix, source, credentials, httpUrl } = await resolveRemoteTarget(target);
  const { args, env } = gitCredentialOptions(
    httpUrl,
    credentials,
    target.kind === 'local' ? target.env : undefined
  );
  try {
    const { stdout } = await execFileAsync(
      'git',
      [...prefix, ...args, 'ls-remote', ...lsArgs(source)],
      { timeout: REMOTE_READ_TIMEOUT_MS, env }
    );
    return { status: 'read', stdout };
  } catch (error) {
    const err = error as Error & { code?: string | number; killed?: boolean };
    if (typeof err.code !== 'number' && !err.killed) throw error;
    // `source` is a remote name or a URL `validateCloneUrl` accepted, so it holds no
    // credentials; stderr can, so the evidence passes through the mask.
    return {
      status: 'unavailable',
      evidence: maskGitText(unreadableEvidence(`git ls-remote ${source}`, err), credentials),
      ...(target.kind === 'local' ? { failure: err } : {}),
    };
  }
}

/** Why git could not read the remote, from the failure's fields rather than its message. */
function unreadableEvidence(
  command: string,
  error: Error & { code?: string | number; signal?: string; stderr?: string }
): string {
  if (error instanceof GitFailure && error.kind === 'timeout')
    return `${command} timed out after ${REMOTE_READ_TIMEOUT_MS / 1000}s`;
  if (typeof error.code !== 'number')
    return `${command} was killed (${error.signal ?? 'no signal'})`;
  const stderr = error.stderr?.trim();
  return `${command} exited with code ${error.code}${stderr ? `: ${stderr}` : ''}`;
}

async function resolveRemoteTarget(target: RemoteBranchTarget) {
  let prefix: string[];
  let source: string;
  let credentials: CloneCredentials | undefined;
  let httpUrl: URL | null = null;
  if (target.kind === 'local') {
    await execFileAsync('git', ['-C', target.repoPath, 'rev-parse', '--git-dir'], {
      timeout: 10000,
    });
    prefix = ['-C', target.repoPath];
    source = target.remote;
  } else {
    const validated = validateCloneUrl(target.url);
    if (!validated.ok) throw new Error(validated.error);
    prefix = [];
    source = validated.url;
    httpUrl = validated.httpUrl;
    credentials = target.credentials;
  }
  return { prefix, source, credentials, httpUrl };
}

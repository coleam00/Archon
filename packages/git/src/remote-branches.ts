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
  { status: 'available'; defaultBranch: BranchName | null } | RemoteUnavailable;
export type RemoteBranchPresence = { status: 'available'; exists: boolean } | RemoteUnavailable;
/** The commit every branch on the remote is at. */
export type RemoteHeads = { status: 'available'; commits: string[] } | RemoteUnavailable;

/**
 * The remote, or with no remote (`remote` null) the local repository, does not have the base
 * branch. Git cannot know where the branch name came from,
 * so the message states only the fact; a caller that knows the setting the name came from
 * passes its `fix`, which is appended.
 */
export class ConfiguredBaseBranchNotFoundError extends Error {
  constructor(
    readonly branch: string,
    readonly remote: string | null,
    fix?: string,
    options?: ErrorOptions
  ) {
    const fact =
      remote === null
        ? `Base branch '${branch}' does not exist locally, and the repository has no git remote.`
        : `Base branch '${branch}' not found on remote '${remote}'.`;
    super(`${fact}${fix === undefined ? '' : ` ${fix}`}`, options);
    this.name = 'ConfiguredBaseBranchNotFoundError';
  }
}

export class InvalidBaseBranchError extends Error {
  constructor(branch: string) {
    super(`Invalid base branch '${branch}'`);
    this.name = 'InvalidBaseBranchError';
  }
}

/**
 * Refuse a name git would not accept as a branch. An option (`-x`) or a glob (`*`, `?`,
 * `[`, which would match other refs as a pattern) is refused before any git runs;
 * `check-ref-format` judges the rest.
 */
export async function validateBranchName(branch: string): Promise<void> {
  if (!branch.trim() || branch !== branch.trim() || branch.startsWith('-') || /[*?[]/.test(branch))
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

/** How long a remote read may take, unless its caller says otherwise, before git is stopped. */
const REMOTE_READ_TIMEOUT_MS = 10_000;

/** `timeoutMs` replaces the 10 s deadline for a caller that can wait longer. */
export interface RemoteReadOptions {
  timeoutMs?: number;
}

/**
 * The default branch the remote advertises, without fetching or using cached remote HEAD.
 * The server still sends its whole advertisement: git's CLI has no way to ask for `HEAD`
 * alone, and a `refs/heads/` prefix would leave `HEAD` out.
 */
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
 * Whether the remote has branch `name`. The name is validated first, so it cannot become
 * an option or a glob. Over protocol v2 the server sends its branches only, not pull refs
 * or tags; over v0 it sends everything and only the output is filtered. A pattern matches
 * the tail of a ref (`refs/heads/foo` also returns `refs/heads/x/refs/heads/foo`), so
 * only an exact match counts.
 */
export async function inspectRemoteBranch(
  target: RemoteBranchTarget,
  name: string,
  options: RemoteReadOptions = {}
): Promise<RemoteBranchPresence> {
  await validateBranchName(name);
  const ref = `refs/heads/${name}`;
  // A positional pattern only filters what git prints. Over protocol v2, `--heads` is what
  // makes git send `ref-prefix refs/heads/`, so the server leaves out everything else; v0
  // has no ref-prefix and still sends every ref. (`--branches` is its newer name, from
  // git 2.46; `--heads` also runs on the git the image ships.)
  const read = await lsRemote(
    target,
    source => ['--heads', '--quiet', '--', source, ref],
    options.timeoutMs
  );
  if (read.status === 'unavailable') return read;
  const exists = read.stdout.split('\n').some(line => {
    const [value, advertised] = line.split('\t');
    return advertised === ref && COMMIT.test(value);
  });
  return { status: 'available', exists };
}

/** The commits the remote's branches are at now, read from the remote and not a tracking ref. */
export async function inspectRemoteHeads(target: RemoteBranchTarget): Promise<RemoteHeads> {
  const read = await lsRemote(target, source => ['--heads', '--quiet', '--', source]);
  if (read.status === 'unavailable') return read;
  const commits = read.stdout.split('\n').map(line => line.split('\t')[0]);
  return { status: 'available', commits: commits.filter(commit => COMMIT.test(commit)) };
}

const COMMIT = /^[0-9a-f]+$/;

/**
 * Run `git ls-remote` against `target`. A remote that git could not read (a non-zero exit, or
 * git stopped by the time limit) is `unavailable` with evidence built from the failure's
 * fields; a local or spawn failure is thrown, since no remote was asked.
 */
async function lsRemote(
  target: RemoteBranchTarget,
  lsArgs: (source: string) => string[],
  timeoutMs = REMOTE_READ_TIMEOUT_MS
): Promise<{ status: 'read'; stdout: string } | RemoteUnavailable> {
  const { prefix, source, credentials, httpUrl } = resolveRemoteTarget(target);
  const { args, env } = gitCredentialOptions(
    httpUrl,
    credentials,
    target.kind === 'local' ? target.env : undefined
  );
  try {
    const { stdout } = await execFileAsync(
      'git',
      [...prefix, ...args, 'ls-remote', ...lsArgs(source)],
      { timeout: timeoutMs, env }
    );
    return { status: 'read', stdout };
  } catch (error) {
    const err = error as Error & { code?: string | number; killed?: boolean };
    if (typeof err.code !== 'number' && !err.killed) throw error;
    // Git exits 128 alike for a remote it cannot reach and a local repository it cannot read,
    // and no failure kind covers every broken repository. So the repository is asked on its
    // own, and its error is thrown when it is the broken one.
    if (target.kind === 'local' && typeof err.code === 'number')
      await execFileAsync('git', ['-C', target.repoPath, 'rev-parse', '--git-dir'], {
        timeout: 10000,
      });
    // `source` is a remote name or a URL `validateCloneUrl` accepted, so it holds no
    // credentials; stderr can, so the evidence passes through the mask.
    return {
      status: 'unavailable',
      evidence: maskGitText(
        unreadableEvidence(`git ls-remote ${source}`, err, timeoutMs),
        credentials
      ),
      ...(target.kind === 'local' ? { failure: err } : {}),
    };
  }
}

/** Why git could not read the remote, from the failure's fields rather than its message. */
function unreadableEvidence(
  command: string,
  error: Error & { code?: string | number; signal?: string; stderr?: string },
  timeoutMs: number
): string {
  if (error instanceof GitFailure && error.kind === 'timeout')
    return `${command} timed out after ${timeoutMs / 1000}s`;
  if (typeof error.code !== 'number')
    return `${command} was killed (${error.signal ?? 'no signal'})`;
  const stderr = error.stderr?.trim();
  return `${command} exited with code ${error.code}${stderr ? `: ${stderr}` : ''}`;
}

function resolveRemoteTarget(target: RemoteBranchTarget) {
  let prefix: string[];
  let source: string;
  let credentials: CloneCredentials | undefined;
  let httpUrl: URL | null = null;
  if (target.kind === 'local') {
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

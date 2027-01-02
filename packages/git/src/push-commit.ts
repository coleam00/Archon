/**
 * Push one commit to one branch of a repository, with a credential no program the checkout
 * configures can reach.
 *
 * The push runs in a bare repository made for this call, with an empty config and no hooks. It
 * borrows the commit's objects from the checkout, so the checkout's hooks, signing program,
 * credential helpers and URL rewrites do not exist for the git process that holds the credential.
 */
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from '@archon/paths/logger';
import { isMissingPathError } from '@archon/paths/missing-path';
import { withoutRepositorySelectors } from './archon-commit';
import { gitCredentialOptions, sanitizeGitError } from './credentials';
import { GitFailure } from './errors';
import { execFileAsync } from './exec';
import { GIT_FETCH_TIMEOUT_MS } from './git-timeouts';
import type { CloneCredentials } from './repo';

/** Lazy, so a test's logger mock is in place first. */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  cachedLog ??= createLogger('git');
  return cachedLog;
}

interface PushEvidence {
  /** Git's own words, credentials masked: for a person to read, never to branch on. */
  evidence: string;
  exitCode?: number;
}

export type PushCommitResult =
  | { status: 'pushed' }
  /**
   * Nothing was written. `no_commit`: the checkout does not have the commit. `rejected`: the
   * repository answered and refused this branch update. `failed`: the push could not be tried.
   */
  | ({ status: 'refused'; reason: 'no_commit' | 'rejected' | 'failed' } & PushEvidence)
  /** The push was sent and its answer lost, so the branch may be at the commit. */
  | ({ status: 'unknown' } & PushEvidence);

export interface PushCommitInput {
  /** Any checkout that has the commit. Nothing in it changes. */
  checkout: string;
  /** A full commit id. */
  commit: string;
  /** The HTTP(S) address of the repository to push to. */
  url: URL;
  /** The branch to fast-forward, or to create. */
  branch: string;
  credentials: CloneCredentials;
  /** Ends the whole push. The caller reads `signal.aborted` to tell a deadline from a failure. */
  signal: AbortSignal;
}

/** The environment of every git call in the scratch repository: nothing configures it but us. */
function scratchEnv(home: string, config: string): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))
    ),
    // libcurl reads a `.netrc` in the home directory and would push as whoever it names.
    HOME: home,
    USERPROFILE: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: config,
    // Set and empty, it also keeps git from falling back to SSH_ASKPASS.
    GIT_ASKPASS: '',
    LC_ALL: 'C',
  };
}

/** The bare repository in `scratch`, borrowing the objects of `checkout`. */
async function borrowObjects(
  scratch: string,
  env: NodeJS.ProcessEnv,
  { checkout, signal }: PushCommitInput
): Promise<string> {
  // The one git call in the checkout. It gets no credential and runs nothing the config names.
  const { stdout } = await execFileAsync(
    'git',
    [
      '-C',
      checkout,
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'objects',
      '--git-path',
      'shallow',
    ],
    { env: withoutRepositorySelectors(process.env), signal }
  );
  const [objects, shallow] = stdout.trimEnd().split(/\r?\n/);
  if (!objects || !shallow) throw new Error(`unexpected git rev-parse output: ${stdout}`);
  const repository = join(scratch, 'push.git');
  // An empty template leaves the repository without a hooks directory.
  await execFileAsync('git', ['init', '--quiet', '--bare', '--template=', repository], {
    env,
    signal,
  });
  await writeFile(join(repository, 'objects', 'info', 'alternates'), `${objects}\n`);
  // A shallow clone lacks the parents of its oldest commits, and only this file says so.
  await copyFile(shallow, join(repository, 'shallow')).catch((error: unknown) => {
    if (!isMissingPathError(error)) throw error;
  });
  return repository;
}

/** The status git's `--porcelain` output gives `refspec`; undefined when it gives none. */
function refStatus(cause: unknown, refspec: string): { flag: string; summary: string } | undefined {
  const stdout = cause instanceof GitFailure ? (cause.stdout ?? '') : '';
  for (const line of stdout.split(/\r?\n/)) {
    const [flag, target, summary] = line.split('\t');
    if (target === refspec && summary !== undefined) return { flag, summary };
  }
  return undefined;
}

/**
 * Pushes `commit` to `branch`, once and never by force: a branch that is not behind the commit
 * is `rejected`. A branch that does not exist is created, so a caller that means an existing one
 * reads it first.
 */
export async function pushCommit(input: PushCommitInput): Promise<PushCommitResult> {
  const { commit, url, branch, credentials, signal } = input;
  const evidence = (cause: unknown): PushEvidence => ({
    evidence: sanitizeGitError(cause, credentials),
    ...(cause instanceof GitFailure && typeof cause.code === 'number'
      ? { exitCode: cause.code }
      : {}),
  });
  const refused = (
    reason: 'no_commit' | 'rejected' | 'failed',
    cause: unknown
  ): PushCommitResult => ({ status: 'refused', reason, ...evidence(cause) });

  let scratch: string | undefined;
  try {
    let repository: string;
    let env: NodeJS.ProcessEnv;
    try {
      scratch = await mkdtemp(join(tmpdir(), 'archon-push-'));
      const config = join(scratch, 'config');
      await writeFile(config, '');
      env = scratchEnv(scratch, config);
      repository = await borrowObjects(scratch, env, input);
    } catch (cause) {
      return refused('failed', cause);
    }
    try {
      await execFileAsync(
        'git',
        ['-C', repository, 'rev-parse', '--verify', '--quiet', `${commit}^{commit}`],
        { env, signal }
      );
    } catch (cause) {
      return refused(signal.aborted ? 'failed' : 'no_commit', cause);
    }

    const authenticated = gitCredentialOptions(url, credentials, env);
    const refspec = `${commit}:refs/heads/${branch}`;
    const push = (...options: string[]): Promise<unknown> =>
      execFileAsync(
        'git',
        [
          '-C',
          repository,
          ...authenticated.args,
          'push',
          '--porcelain',
          ...options,
          url.href,
          refspec,
        ],
        { env: authenticated.env, timeout: GIT_FETCH_TIMEOUT_MS, signal }
      );
    // Git exits 128 alike for a refused credential and for an answer lost after the write. The
    // dry run signs in, compares the branch and writes nothing, so a failure in it is a refusal.
    try {
      await push('--dry-run');
    } catch (cause) {
      return refused(refStatus(cause, refspec)?.flag === '!' ? 'rejected' : 'failed', cause);
    }
    try {
      await push();
      return { status: 'pushed' };
    } catch (cause) {
      const status = refStatus(cause, refspec);
      // `[remote failure]` has the same flag and means that the remote never reported a result.
      const rejected = status?.flag === '!' && /^\[(?:remote )?rejected\]/.test(status.summary);
      return rejected ? refused('rejected', cause) : { status: 'unknown', ...evidence(cause) };
    }
  } finally {
    // The result says what happened to the branch, which a leftover directory does not change.
    if (scratch !== undefined)
      await rm(scratch, { recursive: true, force: true }).catch((err: unknown) => {
        getLog().warn({ err, scratch }, 'push_commit.scratch_removal_failed');
      });
  }
}

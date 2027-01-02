/**
 * Git's global safe.directory list: adding a path only when git would refuse it
 * on ownership, and removing an entry Archon added once its folder is gone.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { existsSync } from 'fs';
import {
  access,
  appendFile,
  constants,
  lstat,
  mkdtemp,
  open,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  unlink,
} from 'fs/promises';
import { homedir } from 'os';
import { dirname, join, resolve } from 'path';
import { createLogger } from '@archon/paths';
import { isMissingPathError } from '@archon/paths/missing-path';
import { withoutRepositorySelectors } from './archon-commit';
import { GitFailure } from './errors';
import { execFileAsync } from './exec';
import { LOCK_WAIT_MS, waitOutGitLocks } from './lock-wait';
import type { RepoPath } from './types';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('git');
  return cachedLog;
}

async function editSafeDirectory(
  configPath: string,
  path: RepoPath,
  grant: boolean
): Promise<void> {
  const config = await realpath(configPath);
  const lockPath = `${config}.lock`;
  // Use Git's writer lock and publish only the finished edit. Readers retain
  // their accepted trust even if a repair fails after removing the old entry.
  const lock = await open(lockPath, 'wx', 0o600);
  let published = false;
  let closed = false;
  try {
    await lock.chmod((await stat(config)).mode);
    await lock.writeFile(await readFile(config));
    await lock.close();
    closed = true;
    try {
      await execFileAsync(
        'git',
        ['config', '--file', lockPath, '--fixed-value', '--unset-all', 'safe.directory', path],
        { timeout: 10000 }
      );
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 5)) throw error;
    }
    if (grant) {
      // Git writes into the last matching section, after any included resets.
      await appendFile(lockPath, '\n[safe]\n');
      await execFileAsync(
        'git',
        [
          'config',
          '--file',
          lockPath,
          '--fixed-value',
          '--replace-all',
          'safe.directory',
          path,
          path,
        ],
        { timeout: 10000 }
      );
    }
    await rename(lockPath, config);
    published = true;
  } finally {
    if (!closed) {
      try {
        await lock.close();
      } catch (err) {
        getLog().error({ err, lockPath }, 'safe_directory_lock_close_failed');
      }
    }
    if (!published) {
      try {
        await unlink(lockPath);
      } catch (err) {
        getLog().error({ err, lockPath }, 'safe_directory_lock_cleanup_failed');
        tellOperator(
          `Git's config lock could not be removed, so Git may refuse to change its config. Delete ${lockPath}: ${(err as Error).message}`
        );
      }
    }
  }
}

/** The nearest ancestor of a missing `path` that exists: where its first new directory goes. */
async function nearestExistingAncestor(path: string): Promise<string> {
  for (let candidate = dirname(path); ; candidate = dirname(candidate)) {
    try {
      await stat(candidate);
      return candidate;
    } catch (error) {
      if (!isMissingPathError(error) || dirname(candidate) === candidate) throw error;
    }
  }
}

/**
 * Whether git accepts `path` on ownership alone, with no safe.directory entry.
 * Git itself judges: an existing path directly, and a new path by a scratch
 * repository created in its nearest existing ancestor, the directory this
 * process will create the path's first missing component in. So every platform
 * gets git's own rule: the owner uid (and SUDO_UID for root) on POSIX, the owner
 * SID or the Administrators group for its members on Windows, and a refusal on a
 * filesystem that records no owner. When git fails or cannot be asked, as for an
 * existing path that is not a repository or an ancestor this user cannot write, the
 * answer is no, so the caller keeps its grant. A timeout is no answer: it throws, so
 * a slow git is reported as that and never as a reason to write the global config.
 */
async function gitAcceptsOwnership(path: string): Promise<boolean> {
  let scratch: string | undefined;
  // An inherited GIT_DIR (a git hook exports it) would point both calls at that
  // repository, and the probe would judge its owner instead of the path's.
  const env = withoutRepositorySelectors(process.env);
  try {
    let probe = path;
    try {
      await lstat(path);
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      scratch = await mkdtemp(join(await nearestExistingAncestor(path), '.archon-owner-probe-'));
      probe = scratch;
      // No template: copying git's sample hooks would only cost time.
      await execFileAsync('git', ['init', '--quiet', '--template=', scratch], {
        timeout: 10000,
        env,
      });
    }
    // An empty value clears every safe.directory entry, so only ownership is judged.
    await execFileAsync('git', ['-c', 'safe.directory=', '-C', probe, 'rev-parse', '--git-dir'], {
      timeout: 10000,
      env,
    });
    return true;
  } catch (err) {
    if (err instanceof GitFailure && err.kind === 'timeout') {
      const timedOut = new Error(`Git's ownership check of '${path}' timed out: ${err.message}`, {
        cause: err,
      });
      getLog().error({ err: timedOut, path }, 'safe_directory_ownership_check_timed_out');
      throw timedOut;
    }
    getLog().debug({ err, path }, 'safe_directory_ownership_unconfirmed');
    return false;
  } finally {
    if (scratch) {
      const probePath = scratch;
      await rm(probePath, { recursive: true, force: true }).catch((err: unknown) => {
        getLog().error({ err, path: probePath }, 'safe_directory_probe_cleanup_failed');
      });
    }
  }
}

/**
 * The global entries that are exactly `path` or the empty value that resets the
 * list, in the order git reads them. Asking git for only these keeps the output
 * small however many entries the user's config holds.
 */
async function readGlobalSafeDirectories(
  path: string
): Promise<{ source: string; value: string }[]> {
  // Git matches a value pattern as an extended regular expression.
  const pattern = `^(${path.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&')})?$`;
  let fields: string[];
  try {
    const { stdout } = await execFileAsync(
      'git',
      [
        'config',
        '--includes',
        '--show-scope',
        '--show-origin',
        '--null',
        '--get-all',
        'safe.directory',
        pattern,
      ],
      { timeout: 10000 }
    );
    fields = stdout.split('\0').slice(0, -1);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 1)) throw error;
    fields = [];
  }
  const entries: { source: string; value: string }[] = [];
  for (let i = 0; i < fields.length; i += 3) {
    if (fields[i] === 'global') {
      entries.push({ source: fields[i + 1].slice('file:'.length), value: fields[i + 2] });
    }
  }
  return entries;
}

/**
 * Add a directory to git's global safe.directory config when git would refuse it
 * on ownership. Pass `repository` for a worktree: git also checks the owner of the
 * worktree's admin directory inside that repository's `.git`. Skipping paths git
 * accepts keeps concurrent setups off the global config lock. Where they still
 * meet (another owner, a filesystem without owners), a setup waits out the other
 * writer's config lock, bounded, and never removes it; each attempt reads the
 * config again, so a grant another writer published is seen and kept.
 * An ownership check that times out throws before the global config is read or written.
 * Grants persist after setup failure: revocation could remove trust that a
 * concurrent setup accepted for the same path.
 *
 * Returns whether this call added the entry. Only such an entry is the caller's to
 * remove with `removeSafeDirectory` once the folder is gone.
 */
function globalGitConfigPath(): string {
  const home = process.env.HOME || homedir();
  const homeConfig = join(home, '.gitconfig');
  const xdgConfig = join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'git/config');
  return (
    process.env.GIT_CONFIG_GLOBAL ??
    (existsSync(homeConfig) ? homeConfig : existsSync(xdgConfig) ? xdgConfig : homeConfig)
  );
}

/** Resolve a symlink chain even when the final target file does not exist yet. */
async function resolveTargetPath(filePath: string): Promise<string> {
  let current = filePath;
  for (let depth = 0; depth < 16; depth += 1) {
    try {
      const info = await lstat(current);
      if (!info.isSymbolicLink()) return current;
      current = resolve(dirname(current), await readlink(current));
    } catch {
      return current;
    }
  }
  return current;
}

/**
 * Whether a global config write failure may be another writer holding `config.lock`:
 * an exclusive lock create that saw `EEXIST`, or a `git config` exit 255 when the lock
 * file exists or its target directory is writable. Exit code 4 (cannot write config file,
 * such as a bind-mounted `.gitconfig`) and exit 255 on an unwritable directory fail once.
 */
async function mayBeHeldConfigLock(error: unknown): Promise<boolean> {
  if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return true;
  if (!(error instanceof GitFailure && error.kind === 'unclassified' && error.code === 255)) {
    return false;
  }
  const configPath = globalGitConfigPath();
  if (!configPath) return false;
  if (existsSync(`${configPath}.lock`)) return true;
  try {
    const resolved = await realpath(configPath);
    if (existsSync(`${resolved}.lock`)) return true;
    await access(dirname(resolved), constants.W_OK);
    return true;
  } catch (err) {
    if (!isMissingPathError(err)) return false;
    const target = await resolveTargetPath(configPath);
    if (existsSync(`${target}.lock`)) return true;
    try {
      await access(await nearestExistingAncestor(target), constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }
}

export async function addSafeDirectory(path: RepoPath, repository?: RepoPath): Promise<boolean> {
  if (
    (await gitAcceptsOwnership(path)) &&
    (repository === undefined || (await gitAcceptsOwnership(repository)))
  ) {
    return false;
  }
  try {
    return await waitOutGitLocks(
      () => grantSafeDirectory(path),
      {
        event: 'add_safe_directory',
        path,
      },
      LOCK_WAIT_MS,
      mayBeHeldConfigLock
    );
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, path }, 'add_safe_directory_failed');
    throw new Error(`Failed to add safe directory '${path}': ${err.message}`, { cause: err });
  }
}

/** Make `path` effective in the global list; true when no entry for it existed before. */
async function grantSafeDirectory(path: RepoPath): Promise<boolean> {
  const entries = await readGlobalSafeDirectories(path);
  const values = entries.map(entry => entry.value);
  const grants = entries.filter(entry => entry.value === path);
  if (grants.length === 1 && values.indexOf(path) > values.lastIndexOf('')) return false;
  if (grants.length === 0 && !values.includes('')) {
    await execFileAsync(
      'git',
      ['config', '--global', '--fixed-value', '--replace-all', 'safe.directory', path, path],
      { timeout: 10000 }
    );
    return true;
  }
  const target = await realpath(globalGitConfigPath());
  // Publish effective trust before removing duplicate grants in earlier sources.
  await editSafeDirectory(target, path, true);
  for (const source of new Set(grants.map(entry => entry.source))) {
    if ((await realpath(source)) !== target) await editSafeDirectory(source, path, false);
  }
  return grants.length === 0;
}

/**
 * Remove the global safe.directory entry `addSafeDirectory` reported adding for
 * `path`, once the folder is gone. Both write the same global file. An entry that
 * is already gone, as after an operator removed it by hand, is not an error.
 */
export async function removeSafeDirectory(path: RepoPath): Promise<void> {
  try {
    await waitOutGitLocks(
      async () => {
        try {
          await execFileAsync(
            'git',
            ['config', '--global', '--fixed-value', '--unset-all', 'safe.directory', path],
            { timeout: 10000 }
          );
        } catch (error) {
          // Exit 5: no such entry. Any other exit may be a held lock, so it is retried.
          if (!(error instanceof Error && 'code' in error && error.code === 5)) throw error;
        }
      },
      { event: 'remove_safe_directory', path },
      LOCK_WAIT_MS,
      mayBeHeldConfigLock
    );
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, path }, 'remove_safe_directory_failed');
    throw new Error(`Failed to remove safe directory '${path}': ${err.message}`, { cause: err });
  }
}

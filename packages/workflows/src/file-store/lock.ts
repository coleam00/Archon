import { tellOperator } from '@archon/paths/operator-warning';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { linkSync, unlinkSync } from 'node:fs';
import {
  link,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isPathInside } from '@archon/paths';
import {
  currentProcessOwner,
  isOwnerProvablyGone,
  isSameOwner,
  parseProcessOwner,
  ProcessOwnerRecordError,
  type ProcessOwner,
} from '@archon/paths/process-owner';
import { createLogger } from '@archon/paths/logger';
import { retryWindowsHandles, retryWindowsHandlesSync } from '@archon/paths/windows-handles';

const log = createLogger('file-store');
const queues = new Map<string, Promise<void>>();
/** Tail of the callers still resolving their queue key; see `inQueue`. */
let joining: Promise<unknown> = Promise.resolve();
/** `lock` and `lock.break` paths this module linked but then failed to remove. */
const stranded = new Set<string>();
/**
 * Store roots whose file-store lock this async context currently holds. Both the caller's
 * spelling and the resolved realpath are recorded, so a locked read skips the Windows ENOENT
 * retry without resolving symlinks on every read.
 */
const heldLocks = new AsyncLocalStorage<ReadonlySet<string>>();

export class FileStoreLockHeldError extends Error {
  constructor(
    public readonly path: string,
    /** Null when the lock name exists but its owner record cannot be read. */
    public readonly owner: ProcessOwner | null
  ) {
    super(
      `File store lock ${path} is held by ${
        owner
          ? `${owner.host}:${String(owner.pid)} (${owner.instance})`
          : 'an owner whose record cannot be read'
      }. Check the owner before explicitly removing the lock; elapsed time does not prove death.`
    );
    this.name = 'FileStoreLockHeldError';
  }
}

/**
 * The operation committed and returned `result`, but its lock could not be
 * removed. Do not retry the operation: its work is already done. The lock stays
 * on disk naming this process, so other processes get `FileStoreLockHeldError`
 * until this process's next call on the same root reclaims it, or it exits.
 */
export class FileStoreLockReleaseError extends Error {
  constructor(
    public readonly path: string,
    public readonly result: unknown,
    cause: unknown
  ) {
    super(
      `File store lock ${path} could not be released after the operation committed; ` +
        'do not retry the operation.',
      { cause }
    );
    this.name = 'FileStoreLockReleaseError';
  }
}

export class FileStoreUnsupportedFilesystemError extends Error {
  constructor(root: string, cause: unknown) {
    super(`File store ${root} requires a local filesystem supporting hard links.`, { cause });
    this.name = 'FileStoreUnsupportedFilesystemError';
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
/** Measures waits only, so it must not follow the wall clock, which can be set back. */
const systemClock: Clock = { now: () => performance.now(), sleep: ms => Bun.sleep(ms) };

export async function renameReplacing(source: string, target: string): Promise<number> {
  const { retries } = await retryWindowsHandles('rename', target, () => rename(source, target));
  return retries;
}

export interface ReplacedReadResult {
  value: string | undefined;
  /** Transient Windows ENOENT retries while another process replaced the file. */
  missingRetries: number;
}

export interface ReadReplacedFileOptions {
  /** How long ENOENT is retried on Windows, 100 ms by default. Zero disables ENOENT retries. */
  deadlineMs?: number;
  clock?: Clock;
}

const missingDeadlineMs = 100;
const missingRetryDelaysMs = [1, 2, 5, 10] as const;

function holdsLockFor(path: string): boolean {
  const roots = heldLocks.getStore();
  if (!roots) return false;
  for (const root of roots) if (isPathInside(root, path)) return true;
  return false;
}

async function parentDirectoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(dirname(path))).isDirectory();
  } catch (error) {
    if (hasCode(error, 'ENOENT') || hasCode(error, 'ENOTDIR')) return false;
    return true;
  }
}

async function tryReadText(path: string): Promise<string | undefined> {
  try {
    return (await retryWindowsHandles('read', path, () => readFile(path, 'utf8'))).value;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

async function canRetryMissingRead(
  path: string,
  missingRetries: number,
  elapsedMs: number,
  deadlineMs: number
): Promise<boolean> {
  if (process.platform !== 'win32' || elapsedMs >= deadlineMs || holdsLockFor(path)) return false;
  if (missingRetries > 0) return true;
  return parentDirectoryExists(path);
}

/**
 * Read a file that another process may replace via {@link renameReplacing}.
 *
 * On Windows, renaming over an existing file can briefly leave a window in which opening the
 * target name reports ENOENT. Off Windows, ENOENT returns undefined at once. On Windows, an
 * unlocked read whose parent directory exists retries ENOENT briefly (100 ms elapsed-time bound)
 * so concurrent readers observe the old or new whole file rather than a false miss, while a
 * truly missing document still returns undefined without a long wait.
 */
export async function readReplacedFile(
  path: string,
  { deadlineMs = missingDeadlineMs, clock = systemClock }: ReadReplacedFileOptions = {}
): Promise<ReplacedReadResult> {
  const startedAt = clock.now();
  let missingRetries = 0;
  for (;;) {
    const value = await tryReadText(path);
    if (value !== undefined) {
      if (missingRetries > 0) {
        log.debug({ path, missingRetries }, 'file_store.windows_missing_read_retry');
      }
      return { value, missingRetries };
    }
    const elapsedMs = clock.now() - startedAt;
    if (!(await canRetryMissingRead(path, missingRetries, elapsedMs, deadlineMs))) {
      return { value: undefined, missingRetries };
    }
    const step = missingRetryDelaysMs[missingRetries] ?? 10;
    missingRetries++;
    await clock.sleep(Math.min(step, deadlineMs - elapsedMs));
  }
}

async function remove(path: string): Promise<void> {
  await retryWindowsHandles('unlink', path, async () => {
    try {
      await unlink(path);
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
    }
  });
}

/** The synchronous {@link remove}, for a lock released in the turn that took it. */
function removeSync(path: string): void {
  retryWindowsHandlesSync('unlink', path, () => {
    try {
      unlinkSync(path);
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
    }
  });
}

/** Removes a scratch file. Its failure must never replace the caller's outcome. */
async function discard(path: string): Promise<boolean> {
  try {
    await remove(path);
    return true;
  } catch (error) {
    log.warn({ path, err: error }, 'file_store.cleanup_failed');
    tellOperator(`${path} could not be removed from the file store: ${(error as Error).message}`);
    return false;
  }
}

async function writeOwner(path: string): Promise<void> {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify(currentProcessOwner));
    await file.sync();
  } catch (error) {
    try {
      await file.close();
    } catch (closeError) {
      log.warn({ path, err: closeError }, 'file_store.close_failed');
    }
    throw error;
  }
  await file.close();
}

async function readOwner(path: string): Promise<ProcessOwner | null> {
  const { value: contents } = await retryWindowsHandles('read', path, async () => {
    try {
      return await readFile(path, 'utf8');
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return null;
      throw error;
    }
  });
  if (contents === null) return null;
  let record: unknown;
  try {
    record = JSON.parse(contents);
  } catch (error) {
    throw new ProcessOwnerRecordError(path, error);
  }
  return parseProcessOwner(record, path);
}

const hostFingerprint = createHash('sha256').update(currentProcessOwner.host).digest('hex');
const scratchUuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const scratchPattern = new RegExp(
  `^\\.(lock|probe)-v1-([0-9a-f]{64})-([1-9][0-9]*)-(${scratchUuid})-${scratchUuid}(\\.link)?$`
);

function scratchName(kind: 'lock' | 'probe'): string {
  return `.${kind}-v1-${hostFingerprint}-${String(currentProcessOwner.pid)}-${currentProcessOwner.instance}-${randomUUID()}`;
}

async function readScratchOwner(name: string, path: string): Promise<ProcessOwner | null> {
  // Older writers used UUID-only names; their owner evidence is still in the contents.
  if (!name.startsWith('.lock-v1-') && !name.startsWith('.probe-v1-')) return readOwner(path);
  const match = scratchPattern.exec(name);
  if (!match || (match[1] === 'lock' && match[5])) throw new ProcessOwnerRecordError(path);
  const owner = parseProcessOwner(
    { host: currentProcessOwner.host, pid: Number(match[3]), instance: match[4] },
    path
  );
  return match[2] === hostFingerprint ? owner : null;
}

async function tryLink(source: string, target: string): Promise<boolean> {
  const { value } = await retryWindowsHandles('link', target, async () => {
    try {
      await link(source, target);
      return true;
    } catch (error) {
      if (hasCode(error, 'EEXIST')) return false;
      throw error;
    }
  });
  return value;
}

/** How the work under a lock ended, and how the lock's release did. */
interface LockedOutcome<T> {
  readonly operation: PromiseSettledResult<T>;
  readonly release: PromiseSettledResult<void>;
}

function settleSync<T>(run: () => T): PromiseSettledResult<T> {
  try {
    return { status: 'fulfilled', value: run() };
  } catch (reason) {
    return { status: 'rejected', reason };
  }
}

/**
 * Takes the lock, runs `operation` and releases the lock in one synchronous turn, or returns
 * null when the lock is held. Nothing may await between the link and the release: other work
 * in this process would then run, for as long as it likes, while the lock is held. Failures
 * are returned, not thrown, so the Windows retry only ever repeats the link.
 */
async function tryRunLocked<T>(
  candidate: string,
  path: string,
  operation: () => T
): Promise<LockedOutcome<T> | null> {
  const { value } = await retryWindowsHandles('link', path, async () => {
    try {
      linkSync(candidate, path);
    } catch (error) {
      if (hasCode(error, 'EEXIST')) return null;
      throw error;
    }
    return {
      operation: settleSync(operation),
      release: settleSync(() => {
        removeSync(path);
      }),
    };
  });
  return value;
}

/**
 * Waits for the lock: calls `take` until it returns something other than null, which means
 * it took the lock.
 *
 * A `lock` or `lock.break` this module failed to remove still names this
 * process, so waiting on it would block the process on itself. Such a path is
 * reclaimed only when it is in `stranded` and still names this process. A path
 * that merely names this process, never recorded here, is waited on: it may
 * belong to another copy of this module. That relies on `lock.ts` and
 * `@archon/paths/process-owner` each loading once per process, as the queue
 * and the owner record are both per copy.
 */
async function acquire<T>(
  root: string,
  timeoutMs: number,
  clock: Clock,
  take: (candidate: string, path: string) => Promise<T | null>
): Promise<T> {
  const attempt: LockAttempt = {
    path: join(root, 'lock'),
    breaker: join(root, 'lock.break'),
    candidate: join(root, scratchName('lock')),
  };
  const { path, candidate } = attempt;
  const deadline = clock.now() + timeoutMs;
  let reported = false;
  try {
    await writeOwner(candidate);
    for (;;) {
      const taken = await take(candidate, path);
      if (taken !== null) {
        stranded.delete(path);
        return taken;
      }
      // One clock read decides the deadline for the whole pass, so the error names the
      // holder that blocked this pass.
      const expired = clock.now() >= deadline;
      const owner = await readOwner(path);
      if (!owner) {
        // The holder released between our link and read: retry at once. A lock name that
        // blocks the link but never reads as an owner must not outlast the deadline.
        if (expired) throw new FileStoreLockHeldError(path, null);
        continue;
      }
      if (await reclaimStranded(path, owner)) continue;
      if (!reported) {
        log.info({ path, owner }, 'file_store.lock_wait');
        reported = true;
      }
      if (isOwnerProvablyGone(owner) && (await breakStaleLock(attempt, owner, expired))) continue;
      if (expired) throw new FileStoreLockHeldError(path, owner);
      await clock.sleep(5 + Math.floor(Math.random() * 10));
    }
  } finally {
    await discard(candidate);
  }
}

interface LockAttempt {
  readonly path: string;
  readonly breaker: string;
  /** This attempt's owner record, linked to `path` to take the lock and to `breaker` to break it. */
  readonly candidate: string;
}

/** Removes `path` when this process stranded it and it still names this process. */
async function reclaimStranded(path: string, owner: ProcessOwner | null): Promise<boolean> {
  if (!owner || !stranded.has(path) || !isSameOwner(owner, currentProcessOwner)) return false;
  log.warn({ path }, 'file_store.lock_reclaimed');
  await remove(path);
  stranded.delete(path);
  return true;
}

/**
 * Breaks a lock whose owner is provably gone, holding `lock.break` so only one process
 * breaks it. True when the caller should retry at once; false when it should wait.
 */
async function breakStaleLock(
  attempt: LockAttempt,
  owner: ProcessOwner,
  expired: boolean
): Promise<boolean> {
  const { path, breaker, candidate } = attempt;
  if (await tryLink(candidate, breaker)) {
    stranded.delete(breaker);
    try {
      const now = await readOwner(path);
      if (now && isSameOwner(owner, now) && isOwnerProvablyGone(now)) await remove(path);
    } finally {
      if (!(await discard(breaker))) stranded.add(breaker);
    }
    return true;
  }
  const breakOwner = await readOwner(breaker);
  if (await reclaimStranded(breaker, breakOwner)) return true;
  // A second automatic breaker would recreate the race this mutex prevents.
  if (breakOwner && (isOwnerProvablyGone(breakOwner) || expired)) {
    throw new FileStoreLockHeldError(breaker, breakOwner);
  }
  return false;
}

/**
 * Codes a hard link fails with when the filesystem cannot create one at all.
 * On Windows, EPERM is also a handle still denying access after the retries,
 * so there it is reported as itself rather than as missing hard-link support.
 */
const unsupportedLinkCodes = [
  ...(process.platform === 'win32' ? [] : ['EPERM']),
  'ENOTSUP',
  'EOPNOTSUPP',
  'ENOSYS',
  'EXDEV',
];

export async function probeFileStoreFilesystem(root: string): Promise<void> {
  await mkdir(root, { recursive: true });
  const source = join(root, scratchName('probe'));
  const target = `${source}.link`;
  try {
    await writeOwner(source);
    try {
      await retryWindowsHandles('link', target, () => link(source, target));
    } catch (error) {
      if (unsupportedLinkCodes.some(code => hasCode(error, code))) {
        throw new FileStoreUnsupportedFilesystemError(root, error);
      }
      throw error;
    }
  } finally {
    await discard(target);
    await discard(source);
  }
}

/**
 * Removes `.lock-*` and `.probe-*` scratch files a process left when it died
 * between creating and removing them. Versioned names carry ownership even before
 * the contents are written. Legacy files need a readable owner record; unprovable
 * ownership always stays for operator inspection.
 */
async function sweepScratch(root: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error) {
    // The sweep is cleanup; failing to list the store must not fail the operation.
    log.warn({ path: root, err: error }, 'file_store.scratch_sweep_skipped');
    tellOperator(`Old lock files in ${root} could not be looked at: ${(error as Error).message}`);
    return;
  }
  for (const name of names) {
    if (!name.startsWith('.lock-') && !name.startsWith('.probe-')) continue;
    const path = join(root, name);
    try {
      const owner = await readScratchOwner(name, path);
      if (owner && isOwnerProvablyGone(owner)) await discard(path);
    } catch (error) {
      log.warn({ path, err: error }, 'file_store.scratch_sweep_skipped');
      tellOperator(`Old lock files in ${root} could not be looked at: ${(error as Error).message}`);
    }
  }
}

/**
 * Runs `run` after every earlier in-process caller on the same store, passing the store's
 * real path. Dead scratch files are swept first, before the lock is taken.
 */
async function inQueue<T>(root: string, run: (key: string) => Promise<T>): Promise<T> {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => (finish = resolve));
  // Concurrent realpath calls settle in any order, so callers resolve their key one at a
  // time; otherwise a later caller can join the queue first and commit before an earlier one.
  const joined = joining.then(async () => {
    const key = await realpath(root);
    const previous = queues.get(key) ?? Promise.resolve();
    queues.set(key, pending);
    return { key, previous };
  });
  joining = joined.catch(() => undefined);
  const { key, previous } = await joined;
  await previous;
  try {
    await sweepScratch(key);
    return await run(key);
  } finally {
    finish();
    if (queues.get(key) === pending) queues.delete(key);
  }
}

/**
 * The operation's result or error. A lock that could not be released is recorded as stranded;
 * it is thrown only when the operation succeeded, so it never replaces the operation's error.
 */
function concludeLocked<T>(key: string, { operation, release }: LockedOutcome<T>): T {
  const path = join(key, 'lock');
  if (release.status === 'rejected') stranded.add(path);
  if (operation.status === 'rejected') {
    if (release.status === 'rejected') {
      log.warn({ path, err: release.reason }, 'file_store.release_failed');
      tellOperator(
        `The file store's lock could not be released: ${(release.reason as Error).message}`
      );
    }
    throw operation.reason;
  }
  if (release.status === 'rejected') {
    throw new FileStoreLockReleaseError(path, operation.value, release.reason);
  }
  return operation.value;
}

/**
 * Runs `operation` holding the store's lock, for work that must await. Every await lets other
 * work in this process run while the lock stays held, so short work that needs no await
 * belongs in {@link withFileStoreLockSync}.
 */
export async function withFileStoreLock<T>(
  root: string,
  operation: () => Promise<T>,
  timeoutMs = 10_000,
  clock: Clock = systemClock
): Promise<T> {
  return inQueue(root, async key => {
    const path = await acquire(key, timeoutMs, clock, async (candidate, lock) =>
      (await tryLink(candidate, lock)) ? lock : null
    );
    const lockedRoots = new Set(heldLocks.getStore()).add(root).add(key);
    const [ran] = await Promise.allSettled([heldLocks.run(lockedRoots, async () => operation())]);
    const [release] = await Promise.allSettled([remove(path)]);
    return concludeLocked(key, { operation: ran, release });
  });
}

/**
 * {@link withFileStoreLock} for short, fixed work: it waits asynchronously, then takes the
 * lock, runs `operation` and releases the lock in one synchronous turn. Nothing else in this
 * process, such as a long database read, can keep the lock held. Both forms exclude each other.
 */
export async function withFileStoreLockSync<T>(
  root: string,
  operation: () => T extends PromiseLike<unknown> ? never : T,
  timeoutMs = 10_000,
  clock: Clock = systemClock
): Promise<T> {
  return inQueue(root, async key =>
    concludeLocked(
      key,
      await acquire(key, timeoutMs, clock, (candidate, path) =>
        tryRunLocked<T>(candidate, path, operation)
      )
    )
  );
}

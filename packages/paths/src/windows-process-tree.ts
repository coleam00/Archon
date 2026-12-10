/*
 * Ending a process tree on Windows, and proving it ended.
 *
 * Windows has no process group to signal. `taskkill /T` kills the tree it can see from the
 * root, so it misses a descendant whose parent already exited or that was spawned during its
 * walk, and its exit code says neither: it is non-zero when a member exited during the walk
 * (or the root was already gone), and zero even when a member survived. Signal 0 is no proof
 * either: it can fail to report a process gone that no listing shows any more. The proof
 * here is the process table, read through kernel32 (a Toolhelp snapshot, then each process's
 * creation time), which takes milliseconds: the stop returns only once no member of the tree
 * is listed.
 *
 * A root already gone from the table can still be identified through its process object,
 * which Windows keeps, with its PID and creation time, while any handle to it is open. Only
 * the caller can say that the object holding the PID is its own child: a spawner that has not
 * observed the child's exit still holds its handle (`rootHeld`). A PID alone says nothing,
 * since the object now holding it may belong to a later holder. A console host the root
 * started can outlive it and still name it as parent; the held root's creation time tells
 * such a descendant from an earlier holder's orphan.
 */
import { dlopen, FFIType, ptr } from 'bun:ffi';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Upper bound on one `taskkill`. */
const TASKKILL_TIMEOUT_MS = 30_000;

/**
 * How long after `taskkill` the stop keeps reading the table for the tree to leave it. A
 * process that is terminating stays listed until its teardown ends, for milliseconds on a
 * quiet machine and longer on a loaded one, and refuses a second kill meanwhile (EPERM).
 * Reaching the deadline never counts as proof that anything ended. Kept well inside the 3 s
 * a worktree setup timeout allows for its whole stop.
 */
const CONFIRM_DEADLINE_MS = 1_500;
/** Wait between two reads of the table while members are still listed. */
const CONFIRM_POLL_MS = 25;

export interface WindowsProcessRow {
  readonly pid: number;
  readonly parentPid: number;
  /** The executable's file name, for reports only; never used to decide anything. */
  readonly name: string;
  /**
   * Creation time as a FILETIME (100 ns units). Pins the process's identity across PID
   * reuse. Null when the process could not be opened to read it.
   */
  readonly created: bigint | null;
}

export interface WindowsProcessListing {
  /** FILETIME read after the table was enumerated. */
  readonly takenAt: bigint;
  readonly rows: readonly WindowsProcessRow[];
}

interface TreeMember {
  readonly pid: number;
  readonly created: bigint | null;
  /** Time of the first listing that no longer showed this process. */
  goneBy: bigint | undefined;
}

/**
 * The members of one process tree, tracked across successive listings.
 *
 * Membership is identity, never a name: a process joins when its parent is a member, it
 * was created no earlier than that parent, and, when the parent has exited, no later than
 * the listing that first showed the parent gone. Windows keeps a child's `ParentProcessId`
 * after the parent exits, so this still finds a child whose parent ended before it did,
 * which is what `taskkill /T` misses.
 *
 * A process whose creation time could not be read is pinned by its PID alone, and so is a
 * child of a member that has one: it is kept as a member while that PID is listed, so the
 * stop never reports a tree ended on an identity it could not read.
 *
 * Known limit: a member that exits, has its PID reused, and whose reuser spawns a child
 * before the next listing makes that child indistinguishable from a real descendant.
 * Windows records no parent identity beyond the PID. The window is one listing interval,
 * a few milliseconds.
 */
export class WindowsProcessTree {
  private readonly members: TreeMember[];

  private constructor(root: Pick<WindowsProcessRow, 'pid' | 'created'>) {
    this.members = [{ pid: root.pid, created: root.created, goneBy: undefined }];
  }

  /**
   * The tree as `listing` shows it. A root it does not list was gone by then: its children
   * are those created between `root.created` and that listing.
   */
  static fromRoot(
    root: Pick<WindowsProcessRow, 'pid' | 'created'>,
    listing: WindowsProcessListing
  ): WindowsProcessTree {
    const tree = new WindowsProcessTree(root);
    tree.observe(listing);
    return tree;
  }

  /** Record `listing` and return the PIDs of members it still shows running. */
  observe(listing: WindowsProcessListing): number[] {
    for (const member of this.members) {
      if (member.goneBy !== undefined) continue;
      if (!listing.rows.some(row => isMember(row, member))) member.goneBy = listing.takenAt;
    }
    let grew = true;
    while (grew) {
      grew = false;
      for (const row of listing.rows) {
        if (this.members.some(member => isMember(row, member))) continue;
        if (this.members.some(parent => isChildOf(row, parent))) {
          this.members.push({ pid: row.pid, created: row.created, goneBy: undefined });
          grew = true;
        }
      }
    }
    return this.members.filter(member => member.goneBy === undefined).map(member => member.pid);
  }
}

function isMember(row: WindowsProcessRow, member: TreeMember): boolean {
  return row.pid === member.pid && (member.created === null || row.created === member.created);
}

function isChildOf(row: WindowsProcessRow, parent: TreeMember): boolean {
  if (row.parentPid !== parent.pid) return false;
  if (row.created === null || parent.created === null) return true;
  return (
    row.created >= parent.created && (parent.goneBy === undefined || row.created < parent.goneBy)
  );
}

const TH32CS_SNAPPROCESS = 0x2;
const INVALID_HANDLE = 0xffff_ffff_ffff_ffffn;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
/**
 * `sizeof(PROCESSENTRY32W)` on 64-bit Windows: `th32ProcessID` is the `DWORD` at 8,
 * `th32ParentProcessID` the `DWORD` at 32, after the pointer-sized heap id at 16, and
 * `szExeFile` the `WCHAR[260]` at 44.
 */
const PROCESS_ENTRY_BYTES = 568;
const PROCESS_ID_OFFSET = 8;
const PARENT_PROCESS_ID_OFFSET = 32;
const EXE_FILE_OFFSET = 44;
const EXE_FILE_BYTES = 520;

function openKernel32() {
  return dlopen('kernel32.dll', {
    CreateToolhelp32Snapshot: { args: [FFIType.u32, FFIType.u32], returns: FFIType.u64 },
    Process32FirstW: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    Process32NextW: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.u64 },
    GetProcessTimes: {
      args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    GetSystemTimeAsFileTime: { args: [FFIType.ptr], returns: FFIType.void },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
  }).symbols;
}

let kernel32: ReturnType<typeof openKernel32> | undefined;
const loadKernel32 = (): ReturnType<typeof openKernel32> => (kernel32 ??= openKernel32());

/**
 * The creation time of the process object holding `pid`, listed or already exited, or null
 * when it cannot be opened to read it.
 */
function creationTime(k: ReturnType<typeof openKernel32>, pid: number): bigint | null {
  const handle = k.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (handle === 0n) return null;
  try {
    const times = Buffer.alloc(32);
    const ok = k.GetProcessTimes(
      handle,
      ptr(times),
      ptr(times.subarray(8)),
      ptr(times.subarray(16)),
      ptr(times.subarray(24))
    );
    return ok === 0 ? null : times.readBigUInt64LE(0);
  } finally {
    k.CloseHandle(handle);
  }
}

/** `szExeFile`, up to its terminating NUL. */
function exeName(entry: Buffer): string {
  const text = entry
    .subarray(EXE_FILE_OFFSET, EXE_FILE_OFFSET + EXE_FILE_BYTES)
    .toString('utf16le');
  const end = text.indexOf('\0');
  return end === -1 ? text : text.slice(0, end);
}

/** One read of the process table: every process with its parent and creation time. */
export function readWindowsProcesses(): WindowsProcessListing {
  if (process.platform !== 'win32')
    throw new Error('The Windows process table exists only on Windows');
  const k = loadKernel32();
  const snapshot = k.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshot === INVALID_HANDLE) throw new Error('Could not read the Windows process table');
  const entries: { pid: number; parentPid: number; name: string }[] = [];
  try {
    const entry = Buffer.alloc(PROCESS_ENTRY_BYTES);
    entry.writeUInt32LE(PROCESS_ENTRY_BYTES, 0);
    for (let more = k.Process32FirstW(snapshot, ptr(entry)); more !== 0; ) {
      entries.push({
        pid: entry.readUInt32LE(PROCESS_ID_OFFSET),
        parentPid: entry.readUInt32LE(PARENT_PROCESS_ID_OFFSET),
        name: exeName(entry),
      });
      more = k.Process32NextW(snapshot, ptr(entry));
    }
  } finally {
    k.CloseHandle(snapshot);
  }
  const rows = entries.map(entry => ({ ...entry, created: creationTime(k, entry.pid) }));
  const now = Buffer.alloc(8);
  k.GetSystemTimeAsFileTime(ptr(now));
  return { takenAt: now.readBigUInt64LE(0), rows };
}

async function runTaskkill(pid: number): Promise<unknown> {
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows';
  return execFileAsync(
    join(systemRoot, 'System32', 'taskkill.exe'),
    ['/PID', String(pid), '/T', '/F'],
    { timeout: TASKKILL_TIMEOUT_MS, windowsHide: true }
  );
}

export interface WindowsTreeStopDeps {
  list: () => Promise<WindowsProcessListing>;
  taskkill: (pid: number) => Promise<unknown>;
  /** End one listed member by its exact PID. */
  kill: (pid: number) => void;
  /**
   * The creation time of the process object holding `pid`, listed or not; null when it
   * cannot be opened.
   */
  created: (pid: number) => bigint | null;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const defaultDeps: WindowsTreeStopDeps = {
  list: async () => readWindowsProcesses(),
  taskkill: runTaskkill,
  kill: pid => process.kill(pid),
  created: pid => creationTime(loadKernel32(), pid),
  now: () => Date.now(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** `pid (name.exe)` for each of `pids`, the name read from `listing` when it shows one. */
const named = (pids: readonly number[], listing: WindowsProcessListing): string =>
  pids
    .map(pid => {
      const name = listing.rows.find(row => row.pid === pid)?.name;
      return name ? `${String(pid)} (${name})` : String(pid);
    })
    .join(', ');

/**
 * End each survivor by its exact PID, right after the listing that showed it. Returns the
 * last failure other than "already gone". A failure is evidence only: a terminating process
 * refuses a kill (EPERM) while it is still listed, and the next listing says whether it left.
 */
function killSurvivors(
  survivors: readonly number[],
  deps: WindowsTreeStopDeps
): string | undefined {
  let failure: string | undefined;
  for (const survivor of survivors) {
    try {
      deps.kill(survivor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') failure = message(error);
    }
  }
  return failure;
}

export interface WindowsTreeRoot {
  /**
   * The caller holds an open handle to the root's process object, so the object holding
   * `pid` is its own child even after the child left the table: a spawner that has not
   * observed the child's exit. The stop reads the root's identity before the event loop can
   * report that exit, since its reads before then are synchronous.
   */
  readonly rootHeld: boolean;
}

/**
 * End the tree rooted at `pid` and return only once a listing shows no member of it.
 * Throws, naming what still runs, when that cannot be shown.
 *
 * A root already gone before the stop, with processes still naming it as their parent, is
 * identified through its process object when the caller holds it (`rootHeld`). Its
 * descendants are then ended by exact PID, without `taskkill`, which cannot walk from a gone
 * root. Otherwise the root's identity is unknown: the claimants may be its orphans or children
 * of another holder of the PID, and nothing is killed on that guess.
 */
export async function terminateWindowsTree(
  pid: number,
  { rootHeld }: WindowsTreeRoot,
  deps: WindowsTreeStopDeps = defaultDeps
): Promise<void> {
  const before = await deps.list();
  const listed = before.rows.find(row => row.pid === pid);
  if (!listed) {
    const claimants = before.rows.filter(row => row.parentPid === pid).map(row => row.pid);
    if (claimants.length === 0) return;
    const created = rootHeld ? deps.created(pid) : null;
    if (created === null)
      throw new Error(
        `Could not confirm process tree ${String(pid)} ended: its root was already gone, ` +
          `its identity is unknown, and processes ${named(claimants, before)} name it as ` +
          'their parent'
      );
    await confirmEnded(pid, WindowsProcessTree.fromRoot({ pid, created }, before), before, deps);
    return;
  }
  const tree = WindowsProcessTree.fromRoot(listed, before);
  // `taskkill /T` does most of the work in one call; its exit code is evidence only.
  let killFailure: string | undefined;
  try {
    await deps.taskkill(pid);
  } catch (error) {
    killFailure = message(error);
  }
  await confirmEnded(pid, tree, await deps.list(), deps, killFailure);
}

/**
 * Kill each member `listing` and the reads after it show, by exact PID, until a read shows
 * none. Throws, naming the survivors, at the deadline.
 */
async function confirmEnded(
  pid: number,
  tree: WindowsProcessTree,
  first: WindowsProcessListing,
  deps: WindowsTreeStopDeps,
  taskkillFailure?: string
): Promise<void> {
  // Read until the table shows no member, so a normal stop costs one read or a few. Each
  // member is killed at most once; a later read, never a kill's result, decides.
  const deadline = deps.now() + CONFIRM_DEADLINE_MS;
  const killed = new Set<number>();
  let killFailure = taskkillFailure;
  let listing = first;
  let survivors = tree.observe(listing);
  while (survivors.length > 0 && deps.now() < deadline) {
    const fresh = survivors.filter(survivor => !killed.has(survivor));
    for (const survivor of fresh) killed.add(survivor);
    killFailure = killSurvivors(fresh, deps) ?? killFailure;
    await deps.sleep(CONFIRM_POLL_MS);
    listing = await deps.list();
    survivors = tree.observe(listing);
  }
  if (survivors.length === 0) return;
  throw new Error(
    `Could not confirm process tree ${String(pid)} ended: processes ` +
      `${named(survivors, listing)} are still running after ${String(CONFIRM_DEADLINE_MS)} ms` +
      (killFailure === undefined ? '' : ` (${killFailure})`)
  );
}

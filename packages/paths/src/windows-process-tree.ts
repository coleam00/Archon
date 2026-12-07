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
 */
import { dlopen, FFIType, ptr } from 'bun:ffi';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Upper bound on one `taskkill`. */
const TASKKILL_TIMEOUT_MS = 30_000;

/**
 * How many listings the stop takes after `taskkill`, killing what each one still shows,
 * before it reports that it could not confirm the tree ended. A bound on attempts, not on
 * time: running out never counts as proof that anything ended.
 */
const MAX_CONFIRM_ROUNDS = 5;

export interface WindowsProcessRow {
  readonly pid: number;
  readonly parentPid: number;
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

  private constructor(root: WindowsProcessRow) {
    this.members = [{ pid: root.pid, created: root.created, goneBy: undefined }];
  }

  /** `undefined` when the root is not listed, since then nothing pins its identity. */
  static fromRoot(rootPid: number, listing: WindowsProcessListing): WindowsProcessTree | undefined {
    const root = listing.rows.find(row => row.pid === rootPid);
    if (!root) return undefined;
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
 * `sizeof(PROCESSENTRY32W)` on 64-bit Windows: `th32ProcessID` is the `DWORD` at 8 and
 * `th32ParentProcessID` the `DWORD` at 32, after the pointer-sized heap id at 16.
 */
const PROCESS_ENTRY_BYTES = 568;
const PROCESS_ID_OFFSET = 8;
const PARENT_PROCESS_ID_OFFSET = 32;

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

/** A process's creation time, or null when it cannot be opened to read it. */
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

/** One read of the process table: every process with its parent and creation time. */
export function readWindowsProcesses(): WindowsProcessListing {
  if (process.platform !== 'win32')
    throw new Error('The Windows process table exists only on Windows');
  kernel32 ??= openKernel32();
  const k = kernel32;
  const snapshot = k.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshot === INVALID_HANDLE) throw new Error('Could not read the Windows process table');
  const entries: { pid: number; parentPid: number }[] = [];
  try {
    const entry = Buffer.alloc(PROCESS_ENTRY_BYTES);
    entry.writeUInt32LE(PROCESS_ENTRY_BYTES, 0);
    for (let more = k.Process32FirstW(snapshot, ptr(entry)); more !== 0; ) {
      entries.push({
        pid: entry.readUInt32LE(PROCESS_ID_OFFSET),
        parentPid: entry.readUInt32LE(PARENT_PROCESS_ID_OFFSET),
      });
      more = k.Process32NextW(snapshot, ptr(entry));
    }
  } finally {
    k.CloseHandle(snapshot);
  }
  const rows = entries.map(({ pid, parentPid }) => ({
    pid,
    parentPid,
    created: creationTime(k, pid),
  }));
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
}

const defaultDeps: WindowsTreeStopDeps = {
  list: async () => readWindowsProcesses(),
  taskkill: runTaskkill,
  kill: pid => process.kill(pid),
};

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * End each survivor by its exact PID, right after the listing that showed it. Returns the
 * last failure other than "already gone", which the next listing checks for itself.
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

/**
 * End the tree rooted at `pid` and return only once a listing shows no member of it.
 * Throws, naming what still runs, when that cannot be shown.
 *
 * A root already gone before the stop resolves, unless processes still name it as their
 * parent: its identity is unknown then, so they may be its orphans or children of an
 * earlier holder of the PID. Nothing is killed on that guess, neither they nor `pid`.
 */
export async function terminateWindowsTree(
  pid: number,
  deps: WindowsTreeStopDeps = defaultDeps
): Promise<void> {
  const before = await deps.list();
  const tree = WindowsProcessTree.fromRoot(pid, before);
  if (!tree) {
    const claimants = before.rows.filter(row => row.parentPid === pid).map(row => row.pid);
    if (claimants.length === 0) return;
    throw new Error(
      `Could not confirm process tree ${String(pid)} ended: its root was already gone, and ` +
        `processes ${claimants.join(', ')} name it as their parent`
    );
  }
  // `taskkill /T` does most of the work in one call; its exit code is evidence only.
  let killFailure: string | undefined;
  try {
    await deps.taskkill(pid);
  } catch (error) {
    killFailure = message(error);
  }
  let survivors: number[] = [];
  for (let round = 0; round < MAX_CONFIRM_ROUNDS; round++) {
    survivors = tree.observe(await deps.list());
    if (survivors.length === 0) return;
    // Every kill is followed by a listing, so the last round only lists.
    if (round === MAX_CONFIRM_ROUNDS - 1) break;
    killFailure = killSurvivors(survivors, deps) ?? killFailure;
  }
  throw new Error(
    `Could not confirm process tree ${String(pid)} ended: processes ` +
      `${survivors.join(', ')} are still running` +
      (killFailure === undefined ? '' : ` (${killFailure})`)
  );
}

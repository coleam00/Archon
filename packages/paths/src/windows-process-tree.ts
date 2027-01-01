/*
 * Ending a process tree on Windows, and proving it ended.
 *
 * Windows has no process group to signal, and its record of a process's parent is a bare PID
 * that outlives the parent. `taskkill /T` follows that PID alone, so a root that reuses the PID
 * of an exited parent takes that parent's children with it: on a fresh Windows VM, session 1's
 * csrss.exe and winlogon.exe name such a PID, and both are critical processes whose end stops
 * Windows. The stop
 * here reads the process table through kernel32 (a Toolhelp snapshot, then each process's
 * creation time), pins every member by PID and creation time, and ends each one through a
 * handle that it first checks still holds that process. It returns only once no member is
 * listed.
 */
import { dlopen, FFIType, ptr } from 'bun:ffi';

/**
 * How long the stop keeps ending members and reading the table for the tree to leave it. A
 * process that is terminating stays listed until its teardown ends, for milliseconds on a
 * quiet machine and longer on a loaded one, and refuses a second termination meanwhile.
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

/** A process pinned by its PID and creation time; null when the time could not be read. */
export interface WindowsProcessIdentity {
  readonly pid: number;
  readonly created: bigint | null;
}

/** A process as a listing shows it to a reader: its name and start time where they are known. */
export interface TreeProcess {
  readonly pid: number;
  readonly name?: string;
  readonly startedAt?: Date;
}

/** `6496 (conhost.exe, started 2027-01-01T18:49:40.123Z)`, without what is not known. */
export function describeProcess({ pid, name, startedAt }: TreeProcess): string {
  const known = [name, startedAt && `started ${startedAt.toISOString()}`].filter(Boolean);
  return known.length === 0 ? String(pid) : `${String(pid)} (${known.join(', ')})`;
}

/** What a reader is told of a row of the table. */
export function toTreeProcess({ pid, name, created }: WindowsProcessRow): TreeProcess {
  return { pid, name, startedAt: created === null ? undefined : fromFileTime(created) };
}

interface TreeMember extends WindowsProcessIdentity {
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
 * which a walk down from the live root misses.
 *
 * A process whose creation time could not be read is pinned by its PID alone, and so is a
 * child of a member that has one: it is kept as a member while that PID is listed, so the
 * stop never reports a tree ended on an identity it could not read, and never ended, since
 * nothing shows it is the process that joined.
 *
 * Known limit: a member that exits, has its PID reused, and whose reuser spawns a child
 * before the next listing makes that child indistinguishable from a real descendant.
 * Windows records no parent identity beyond the PID. The window is one listing interval,
 * a few milliseconds.
 */
export class WindowsProcessTree {
  private readonly members: TreeMember[];

  private constructor(root: TreeMember) {
    this.members = [root];
  }

  /**
   * The tree rooted at `rootPid`. A listed root pins itself. A root no longer listed is pinned
   * only by `spawnedAt`, the FILETIME its owner read before spawning it: the owner vouches
   * that it held the root's PID from then until now, so a process naming that PID as its
   * parent and created since then is the root's child, and one created earlier is not.
   * `undefined` for a root that is gone with no `spawnedAt`, since then nothing pins it.
   */
  static fromRoot(
    rootPid: number,
    listing: WindowsProcessListing,
    spawnedAt?: bigint
  ): WindowsProcessTree | undefined {
    const root = listing.rows.find(row => row.pid === rootPid);
    if (!root && spawnedAt === undefined) return undefined;
    const tree = new WindowsProcessTree(
      root
        ? { pid: root.pid, created: root.created, goneBy: undefined }
        : { pid: rootPid, created: spawnedAt ?? null, goneBy: listing.takenAt }
    );
    tree.observe(listing);
    return tree;
  }

  /**
   * The tree of a root its owner saw exit, spawned after `spawnedAt`. A listed process with the
   * root's PID is another one by now, so the root is pinned by its spawn time alone. A process
   * whose own parent also exited before `listing` is not found.
   */
  static fromExitedRoot(
    rootPid: number,
    listing: WindowsProcessListing,
    spawnedAt: bigint
  ): WindowsProcessTree {
    return new WindowsProcessTree({ pid: rootPid, created: spawnedAt, goneBy: listing.takenAt });
  }

  /**
   * Record `listing` and return its rows of the members it still shows running. Each row keeps
   * the creation time its member joined with: one that was unreadable then stays null, since a
   * time read later may be that of another process with the same PID.
   */
  observe(listing: WindowsProcessListing): WindowsProcessRow[] {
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
    return this.members.flatMap(member => {
      if (member.goneBy !== undefined) return [];
      const row = listing.rows.find(candidate => isMember(candidate, member));
      return row ? [{ ...row, created: member.created }] : [];
    });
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
const PROCESS_TERMINATE = 0x1;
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
    TerminateProcess: { args: [FFIType.u64, FFIType.u32], returns: FFIType.i32 },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
  }).symbols;
}

let kernel32: ReturnType<typeof openKernel32> | undefined;

/**
 * The creation time of the process `handle` holds, or null when it cannot be read. The four
 * FILETIMEs go into one typed array through pointer offsets: passed as separate Buffer
 * subarrays, the creation time came back zero on Windows CI, which pinned nothing.
 */
function handleCreationTime(k: ReturnType<typeof openKernel32>, handle: bigint): bigint | null {
  const times = new BigUint64Array(4);
  const ok = k.GetProcessTimes(handle, ptr(times), ptr(times, 8), ptr(times, 16), ptr(times, 24));
  return ok === 0 ? null : times[0];
}

/** A process's creation time, or null when it cannot be opened to read it. */
function creationTime(k: ReturnType<typeof openKernel32>, pid: number): bigint | null {
  const handle = k.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (handle === 0n) return null;
  try {
    return handleCreationTime(k, handle);
  } finally {
    k.CloseHandle(handle);
  }
}

/**
 * End the process `member` names, through a handle that is checked to hold that process: a
 * handle keeps its process, so a PID reused after the check cannot be hit. Returns why it
 * could not, or undefined when it was ended or had already exited. Windows refuses to open a
 * process that is terminating, so a refusal is evidence only; the next listing decides.
 */
function endProcess(member: WindowsProcessIdentity): string | undefined {
  kernel32 ??= openKernel32();
  const k = kernel32;
  const handle = k.OpenProcess(
    PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION,
    0,
    member.pid
  );
  if (handle === 0n) return `could not open process ${String(member.pid)}`;
  try {
    // Another process holds the PID now: this member already exited.
    if (handleCreationTime(k, handle) !== member.created) return undefined;
    if (k.TerminateProcess(handle, 1) === 0)
      return `could not terminate process ${String(member.pid)}`;
    return undefined;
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
  kernel32 ??= openKernel32();
  const k = kernel32;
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

export interface WindowsTreeStopDeps {
  list: () => Promise<WindowsProcessListing>;
  /** End one member, pinned by PID and creation time; returns why it could not. */
  end: (member: WindowsProcessIdentity) => string | undefined;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const defaultDeps: WindowsTreeStopDeps = {
  list: async () => readWindowsProcesses(),
  end: endProcess,
  now: () => Date.now(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

/** Milliseconds from the FILETIME epoch, 1601, to the JavaScript one. */
const FILETIME_EPOCH_MS = 11_644_473_600_000n;

/** FILETIME (100 ns units since 1601) of a JavaScript time in milliseconds. */
export function toFileTime(ms: number): bigint {
  return (BigInt(Math.floor(ms)) + FILETIME_EPOCH_MS) * 10_000n;
}

function fromFileTime(created: bigint): Date {
  return new Date(Number(created / 10_000n - FILETIME_EPOCH_MS));
}

const describeRows = (rows: readonly WindowsProcessRow[]): string =>
  rows.map(row => describeProcess(toTreeProcess(row))).join(', ');

/**
 * End the tree rooted at `pid` and return only once a listing shows no member of it.
 * Throws, naming what still runs, when that cannot be shown.
 *
 * `spawnedAt` is the time in milliseconds the owner read just before spawning the root, given
 * only by an owner that has held the root's PID since (it has not yet seen the root exit).
 * Without it, a root already gone resolves unless processes still name it as their parent:
 * they may be its orphans or children of an earlier holder of the PID, so nothing is ended on
 * that guess. With it, the ones created before `spawnedAt` are known not to be the root's.
 *
 * Each member is ended once, by `end`, as soon as a listing shows it; one whose creation time
 * could not be read is never ended, since its identity is unknown, and is reported if it
 * stays. Each later listing finds children started meanwhile.
 */
export async function terminateWindowsTree(
  pid: number,
  spawnedAt?: number,
  deps: WindowsTreeStopDeps = defaultDeps
): Promise<void> {
  const first = await deps.list();
  const tree = WindowsProcessTree.fromRoot(
    pid,
    first,
    spawnedAt === undefined ? undefined : toFileTime(spawnedAt)
  );
  if (!tree) {
    const claimants = first.rows.filter(row => row.parentPid === pid);
    if (claimants.length === 0) return;
    throw new Error(
      `Could not confirm process tree ${String(pid)} ended: its root was already gone, and ` +
        `processes ${describeRows(claimants)} name it as their parent`
    );
  }
  const deadline = deps.now() + CONFIRM_DEADLINE_MS;
  const ended = new Set<number>();
  let failure: string | undefined;
  let survivors = tree.observe(first);
  while (survivors.length > 0 && deps.now() < deadline) {
    for (const member of survivors) {
      if (ended.has(member.pid) || member.created === null) continue;
      ended.add(member.pid);
      failure = deps.end(member) ?? failure;
    }
    await deps.sleep(CONFIRM_POLL_MS);
    survivors = tree.observe(await deps.list());
  }
  if (survivors.length === 0) return;
  throw new Error(
    `Could not confirm process tree ${String(pid)} ended: processes ` +
      `${describeRows(survivors)} are still running after ${String(CONFIRM_DEADLINE_MS)} ms` +
      (failure === undefined ? '' : ` (${failure})`)
  );
}

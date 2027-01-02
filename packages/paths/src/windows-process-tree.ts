/*
 * Ending a process tree on Windows, and proving it ended.
 *
 * Windows has no process group to signal, and its record of a process's parent is a bare PID
 * that outlives the parent. `taskkill /T` follows that PID alone, so a root that reuses the PID
 * of an exited parent takes that parent's children with it: on a fresh Windows VM, session 1's
 * csrss.exe and winlogon.exe name such a PID, and both are critical processes whose end stops
 * Windows. The stop here reads the process table in one system call that gives every process's
 * creation time, pins every member by PID and creation time, and ends each one through a handle
 * that it first checks still holds that process. It returns only once no member is listed.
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
  /** Creation time as a FILETIME (100 ns units). Pins the process's identity across PID reuse. */
  readonly created: bigint;
}

export interface WindowsProcessListing {
  /** FILETIME read after the table was enumerated. */
  readonly takenAt: bigint;
  readonly rows: readonly WindowsProcessRow[];
}

/** A process pinned by its PID and creation time. */
export interface WindowsProcessIdentity {
  readonly pid: number;
  readonly created: bigint;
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
  return { pid, name, startedAt: fromFileTime(created) };
}

interface TreeMember extends WindowsProcessIdentity {
  /**
   * A time by which this process had exited and could start no more children: when the next
   * holder of its PID was created, else when the first listing without it was taken.
   */
  goneBy: bigint | undefined;
}

/**
 * The members of one process tree, tracked across successive listings.
 *
 * Membership is identity, never a name: a process joins when its parent is a member, it
 * was created no earlier than that parent, and, when the parent has exited, no later than it
 * can have lived (`goneBy`). Windows keeps a child's `ParentProcessId` after the parent exits,
 * so this still finds a child whose parent ended before it did, which a walk down from the live
 * root misses.
 *
 * Known limit: Windows records no parent identity beyond the PID. When a member exits and the
 * next holder of its PID starts a child and exits too, all between two listings, nothing shows
 * that the child is not the member's. Two listings are milliseconds apart during a stop or a
 * wait, but for what a node left they can be as far apart as the node's end and the run's.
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
    let member: TreeMember;
    if (root) member = { pid: root.pid, created: root.created, goneBy: undefined };
    else if (spawnedAt !== undefined)
      member = { pid: rootPid, created: spawnedAt, goneBy: listing.takenAt };
    else return undefined;
    const tree = new WindowsProcessTree(member);
    tree.observe(listing);
    return tree;
  }

  /**
   * The tree of a root its owner saw exit, spawned after `spawnedAt`, which alone pins it. A row
   * with its PID may be the root itself on its way out or the PID's next holder, so that row's
   * creation time does not say when the root ended. A process whose own parent also exited
   * before `listing` is not found.
   */
  static fromExitedRoot(
    rootPid: number,
    listing: WindowsProcessListing,
    spawnedAt: bigint
  ): WindowsProcessTree {
    return new WindowsProcessTree({ pid: rootPid, created: spawnedAt, goneBy: listing.takenAt });
  }

  /** Record `listing` and return its rows of the members it still shows running. */
  observe(listing: WindowsProcessListing): WindowsProcessRow[] {
    for (const member of this.members) {
      if (member.goneBy !== undefined) continue;
      const holder = listing.rows.find(row => row.pid === member.pid);
      if (holder?.created !== member.created) member.goneBy = holder?.created ?? listing.takenAt;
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
    return this.members.flatMap(member =>
      member.goneBy === undefined ? listing.rows.filter(row => isMember(row, member)) : []
    );
  }
}

function isMember(row: WindowsProcessRow, member: TreeMember): boolean {
  return row.pid === member.pid && row.created === member.created;
}

function isChildOf(row: WindowsProcessRow, parent: TreeMember): boolean {
  return (
    row.parentPid === parent.pid &&
    row.created >= parent.created &&
    (parent.goneBy === undefined || row.created < parent.goneBy)
  );
}

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PROCESS_TERMINATE = 0x1;

const SYSTEM_PROCESS_INFORMATION_CLASS = 5;
const STATUS_INFO_LENGTH_MISMATCH = 0xc000_0004;
/** Room for the table of a busy machine, so one call usually does. */
const TABLE_BYTES = 1024 * 1024;
/** What processes started between two calls may add. */
const TABLE_SLACK_BYTES = 256 * 1024;
const TABLE_ATTEMPTS = 5;
/**
 * Offsets in a 64-bit `SYSTEM_PROCESS_INFORMATION`, each entry followed by its threads. Microsoft
 * documents the structure but lists `CreateTime` as reserved; phnt's `ntexapi.h` names it.
 */
const CREATE_TIME_OFFSET = 32;
const IMAGE_NAME_LENGTH_OFFSET = 56;
const IMAGE_NAME_POINTER_OFFSET = 64;
const PROCESS_ID_OFFSET = 80;
const PARENT_PROCESS_ID_OFFSET = 88;

function openNtdll() {
  return dlopen('ntdll.dll', {
    NtQuerySystemInformation: {
      args: [FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr],
      returns: FFIType.u32,
    },
  }).symbols;
}

let ntdll: ReturnType<typeof openNtdll> | undefined;

function openKernel32() {
  return dlopen('kernel32.dll', {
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

/** The system's process table as `NtQuerySystemInformation` writes it. */
function readProcessTable(): Buffer {
  ntdll ??= openNtdll();
  const needed = new Uint32Array(1);
  let size = TABLE_BYTES;
  for (let attempt = 0; attempt < TABLE_ATTEMPTS; attempt++) {
    const table = Buffer.alloc(size);
    const status = ntdll.NtQuerySystemInformation(
      SYSTEM_PROCESS_INFORMATION_CLASS,
      ptr(table),
      size,
      ptr(needed)
    );
    if (status === 0) return table;
    if (status !== STATUS_INFO_LENGTH_MISMATCH)
      throw new Error(`Could not read the Windows process table (status 0x${status.toString(16)})`);
    size = Math.max(size, needed[0]) + TABLE_SLACK_BYTES;
  }
  throw new Error('Could not read the Windows process table: it kept outgrowing its buffer');
}

/**
 * One read of the process table: every process with its parent and creation time. The system
 * gives both in one call and without opening a process. Opening one fails while it terminates,
 * and a process without a creation time has no identity: the next holder of its PID, and all
 * that one starts, would count as the tree's.
 */
export function readWindowsProcesses(): WindowsProcessListing {
  if (process.platform !== 'win32')
    throw new Error('The Windows process table exists only on Windows');
  const table = readProcessTable();
  const address = BigInt(ptr(table));
  const rows: WindowsProcessRow[] = [];
  for (let entry = 0, next = -1; next !== 0; entry += next) {
    next = table.readUInt32LE(entry);
    // The name lies in the same buffer; the idle process has none.
    const namePointer = table.readBigUInt64LE(entry + IMAGE_NAME_POINTER_OFFSET);
    const nameStart = namePointer === 0n ? 0 : Number(namePointer - address);
    const nameBytes = namePointer === 0n ? 0 : table.readUInt16LE(entry + IMAGE_NAME_LENGTH_OFFSET);
    rows.push({
      pid: Number(table.readBigUInt64LE(entry + PROCESS_ID_OFFSET)),
      parentPid: Number(table.readBigUInt64LE(entry + PARENT_PROCESS_ID_OFFSET)),
      name: table.toString('utf16le', nameStart, nameStart + nameBytes),
      created: table.readBigUInt64LE(entry + CREATE_TIME_OFFSET),
    });
  }
  kernel32 ??= openKernel32();
  const now = Buffer.alloc(8);
  kernel32.GetSystemTimeAsFileTime(ptr(now));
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
 * Each member is ended once, by `end`, as soon as a listing shows it. Each later listing finds
 * children started meanwhile.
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
      if (ended.has(member.pid)) continue;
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

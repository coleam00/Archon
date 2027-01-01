/*
 * This user's processes on macOS and Linux, each with its arguments, its environment and a
 * start that pins it across PID reuse.
 *
 * `ps` cannot answer this: it prints arguments and environment as one text, so an argument
 * `WORKFLOW_ID=x` reads like the variable, and its start time has one-second resolution. The
 * kernel keeps the two apart: libproc and the KERN_PROCARGS2 sysctl on macOS, `/proc` on Linux.
 *
 * A process's environment is the one it was started with. macOS hides it for Apple's own
 * programs, such as `/bin/bash` and `/bin/sleep`: those read with an empty `env`. Windows is not
 * covered; `windows-process-tree.ts` reads its table for another question.
 *
 * An environment holds credentials: never log one or write one to disk.
 */
import { dlopen, FFIType, ptr } from 'bun:ffi';
import { readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';

/** One process for its whole life: a reused PID has another `start`. */
export interface ProcessIdentity {
  readonly pid: number;
  /** Opaque; only compare it. */
  readonly start: string;
}

export interface ProcessEntry extends ProcessIdentity {
  readonly parentPid: number;
  /** ISO 8601. */
  readonly startedAt: string;
  readonly args: readonly string[];
  /** Empty when the system hides it. */
  readonly env: Readonly<Record<string, string>>;
  /** Null when the system does not say. */
  readonly cwd: string | null;
}

/** What one read of a process's own record says, before its arguments and environment. */
interface ProcessRecord extends ProcessIdentity {
  readonly uid: number;
  readonly parentPid: number;
  readonly startedAt: string;
}

type ProcessDetails = Pick<ProcessEntry, 'args' | 'env' | 'cwd'>;

interface ProcessReader {
  /** Every PID on the machine. Throws when the table cannot be listed. */
  listPids(): number[];
  /** The running process with this PID; undefined when it is gone, a zombie or not readable. */
  record(pid: number): ProcessRecord | undefined;
  details(pid: number): ProcessDetails;
}

/** Whether this platform's process table can be read here. */
export const processTableSupported = process.platform === 'darwin' || process.platform === 'linux';

/** This user's running processes. Throws when the table cannot be listed. */
export function readOwnProcesses(): ProcessEntry[] {
  const reader = processReader();
  const own = process.getuid?.();
  return reader.listPids().flatMap(pid => {
    const record = reader.record(pid);
    if (record === undefined || record.uid !== own) return [];
    const details = reader.details(pid);
    // The PID may have passed to another process between the two reads.
    if (reader.record(pid)?.start !== record.start) return [];
    const { start, parentPid, startedAt } = record;
    return [{ pid, start, parentPid, startedAt, ...details }];
  });
}

/** Whether the process `identity` names still runs: false once it ended or its PID was reused. */
export function isSameProcess({ pid, start }: ProcessIdentity): boolean {
  return processReader().record(pid)?.start === start;
}

/** Whether any process runs under this PID. */
export function isPidRunning(pid: number): boolean {
  return processReader().record(pid) !== undefined;
}

function processReader(): ProcessReader {
  if (process.platform === 'darwin') return darwinReader;
  if (process.platform === 'linux') return linuxReader;
  throw new Error(`The process table is not read on ${process.platform}`);
}

/** `KEY=value` strings as a record; the first of a repeated key counts, as `getenv` has it. */
function parseEnv(entries: readonly string[]): Record<string, string> {
  const env: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const entry of entries) {
    const at = entry.indexOf('=');
    if (at > 0) env[entry.slice(0, at)] ??= entry.slice(at + 1);
  }
  return env;
}

// ---------------------------------------------------------------------------
// macOS
// ---------------------------------------------------------------------------

const loadDarwin = () =>
  dlopen('/usr/lib/libSystem.B.dylib', {
    proc_listallpids: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    proc_pidinfo: {
      args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
    sysctl: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64],
      returns: FFIType.i32,
    },
  }).symbols;

/** Loaded on first use, so importing this module never opens the library. */
let darwinSymbols: ReturnType<typeof loadDarwin> | undefined;
const darwin = (): ReturnType<typeof loadDarwin> => (darwinSymbols ??= loadDarwin());

/** `struct proc_bsdinfo` of <sys/proc_info.h>: its flavor, size and the offsets read here. */
const BSD_INFO = {
  flavor: 3,
  size: 136,
  status: 4,
  parentPid: 16,
  uid: 20,
  startSeconds: 120,
  startMicroseconds: 128,
} as const;
/** `struct proc_vnodepathinfo`: its flavor and size, and where the working folder's path is. */
const VNODE_PATH_INFO = { flavor: 9, size: 2352, cwd: 152 } as const;
const SZOMB = 5;
const CTL_KERN = 1;
const KERN_PROCARGS2 = 49;
/** macOS's ARG_MAX: no process's arguments and environment are larger. */
const ARG_MAX = 1024 * 1024;

/** One `proc_pidinfo` struct; undefined when the process is gone or not readable. */
function pidInfo(pid: number, { flavor, size }: { flavor: number; size: number }) {
  const info = Buffer.alloc(size);
  return darwin().proc_pidinfo(pid, flavor, 0, ptr(info), size) === size ? info : undefined;
}

/**
 * The arguments and environment KERN_PROCARGS2 returns: the argument count, the executable's
 * path, NUL padding, the arguments, then the environment up to an empty string.
 */
function parseProcArgs(raw: Buffer): Pick<ProcessDetails, 'args' | 'env'> {
  const argc = raw.readInt32LE(0);
  let at = raw.indexOf(0, 4);
  while (at >= 0 && at < raw.length && raw[at] === 0) at++;
  const strings = at < 0 ? [] : raw.toString('utf8', at).split('\0');
  const env = strings.slice(argc);
  const end = env.indexOf('');
  return { args: strings.slice(0, argc), env: parseEnv(end < 0 ? env : env.slice(0, end)) };
}

const darwinReader: ProcessReader = {
  listPids: () => {
    // Room for processes that start between the count and the listing.
    const room = darwin().proc_listallpids(null, 0) + 1024;
    const pids = new Int32Array(room);
    const count = darwin().proc_listallpids(ptr(pids), pids.byteLength);
    if (count <= 0) throw new Error('macOS did not list its processes (proc_listallpids)');
    return [...pids.subarray(0, count)].filter(pid => pid > 0);
  },
  record: pid => {
    const info = pidInfo(pid, BSD_INFO);
    if (info === undefined || info.readUInt32LE(BSD_INFO.status) === SZOMB) return undefined;
    const seconds = Number(info.readBigUInt64LE(BSD_INFO.startSeconds));
    const microseconds = Number(info.readBigUInt64LE(BSD_INFO.startMicroseconds));
    return {
      pid,
      start: `${String(seconds)}.${String(microseconds)}`,
      uid: info.readUInt32LE(BSD_INFO.uid),
      parentPid: info.readUInt32LE(BSD_INFO.parentPid),
      startedAt: new Date(seconds * 1000 + Math.floor(microseconds / 1000)).toISOString(),
    };
  },
  details: pid => {
    const mib = new Int32Array([CTL_KERN, KERN_PROCARGS2, pid]);
    const raw = Buffer.allocUnsafe(ARG_MAX);
    const size = new BigUint64Array([BigInt(ARG_MAX)]);
    const failed = darwin().sysctl(ptr(mib), mib.length, ptr(raw), ptr(size), null, 0) !== 0;
    const length = Number(size[0]);
    const paths = pidInfo(pid, VNODE_PATH_INFO);
    const cwd = paths?.toString('utf8', VNODE_PATH_INFO.cwd, paths.indexOf(0, VNODE_PATH_INFO.cwd));
    return {
      ...(failed || length < 4 ? { args: [], env: {} } : parseProcArgs(raw.subarray(0, length))),
      cwd: cwd || null,
    };
  },
};

// ---------------------------------------------------------------------------
// Linux
// ---------------------------------------------------------------------------

/** Ticks per second in `/proc/<pid>/stat`: USER_HZ, 100 on every Linux Bun runs on. */
const USER_HZ = 100;

/** `read()`, or undefined when the process is gone or is not this user's to read. */
function readProc<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ESRCH' || code === 'EACCES' || code === 'EPERM')
      return undefined;
    throw error;
  }
}

/** This boot, which the start ticks count from: its id, and its time in seconds. */
let bootRead: { id: string; seconds: number } | undefined;
function linuxBoot(): { id: string; seconds: number } {
  if (bootRead !== undefined) return bootRead;
  const btime = /^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'))?.[1];
  if (btime === undefined) throw new Error('/proc/stat names no boot time');
  const id = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  return (bootRead = { id, seconds: Number(btime) });
}

const procStrings = (path: string): string[] =>
  (readProc(() => readFileSync(path, 'utf8')) ?? '').replace(/\0$/, '').split('\0');

const linuxReader: ProcessReader = {
  listPids: () =>
    readdirSync('/proc')
      .filter(name => /^\d+$/.test(name))
      .map(Number),
  record: pid => {
    const dir = `/proc/${String(pid)}`;
    const stat = readProc(() => readFileSync(`${dir}/stat`, 'utf8'));
    const uid = readProc(() => statSync(dir).uid);
    if (stat === undefined || uid === undefined) return undefined;
    // proc(5): the name in parentheses may hold anything, so the fields are read after its end,
    // from field 3, the state.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const [state, parentPid] = fields;
    const ticks = fields[22 - 3];
    if (state === 'Z' || state === 'X') return undefined;
    const boot = linuxBoot();
    return {
      pid,
      start: `${boot.id}:${ticks}`,
      uid,
      parentPid: Number(parentPid),
      startedAt: new Date((boot.seconds + Number(ticks) / USER_HZ) * 1000).toISOString(),
    };
  },
  details: pid => {
    const dir = `/proc/${String(pid)}`;
    return {
      args: procStrings(`${dir}/cmdline`),
      env: parseEnv(procStrings(`${dir}/environ`)),
      cwd: readProc(() => readlinkSync(`${dir}/cwd`)) ?? null,
    };
  },
};

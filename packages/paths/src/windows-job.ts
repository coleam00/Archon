/*
 * Windows job objects through kernel32.
 *
 * Windows puts every process a job member creates in the same job, whether or not its parent is
 * still alive, and a member can leave only through a breakaway grant no job here gives. So a
 * job's members are a whole tree, orphans included, which no walk of parent PIDs can see once
 * an intermediate process has exited.
 */
import { dlopen, FFIType, ptr } from 'bun:ffi';

const JOB_OBJECT_QUERY = 0x0004;
const JOB_OBJECT_TERMINATE = 0x0008;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION = 1;
const JOB_OBJECT_BASIC_PROCESS_ID_LIST = 3;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
/**
 * `sizeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)` on 64-bit Windows; `BasicLimitInformation.LimitFlags`
 * is the `DWORD` at 16, after two `LARGE_INTEGER` time limits.
 */
const EXTENDED_LIMIT_INFO_BYTES = 144;
const LIMIT_FLAGS_OFFSET = 16;
/** `sizeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)`; `ActiveProcesses` is the `DWORD` at 40. */
const ACCOUNTING_INFO_BYTES = 48;
const ACTIVE_PROCESSES_OFFSET = 40;
/**
 * `JOBOBJECT_BASIC_PROCESS_ID_LIST`: two `DWORD` counts, the second the ids that follow, then the
 * pointer-sized ids. Windows fails the query when they do not fit.
 */
const PROCESS_IDS_OFFSET = 8;
const PROCESS_ID_BYTES = 8;
const MAX_LISTED_PROCESSES = 4096;
const TERMINATED_EXIT_CODE = 1;
const END_POLL_MS = 50;

function openKernel32() {
  // Handles are u64 so `GetCurrentProcess()`'s pseudo handle (all bits set) survives as a
  // bigint; a null handle is `0n`.
  return dlopen('kernel32.dll', {
    CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u64 },
    OpenJobObjectW: { args: [FFIType.u32, FFIType.i32, FFIType.ptr], returns: FFIType.u64 },
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.u64 },
    GetCurrentProcess: { args: [], returns: FFIType.u64 },
    AssignProcessToJobObject: { args: [FFIType.u64, FFIType.u64], returns: FFIType.i32 },
    SetInformationJobObject: {
      args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
    TerminateJobObject: { args: [FFIType.u64, FFIType.u32], returns: FFIType.i32 },
    QueryInformationJobObject: {
      args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
      returns: FFIType.i32,
    },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
  }).symbols;
}

let kernel32: ReturnType<typeof openKernel32> | undefined;

function native(): ReturnType<typeof openKernel32> {
  if (process.platform !== 'win32') throw new Error('Windows job objects exist only on Windows');
  kernel32 ??= openKernel32();
  return kernel32;
}

function wideString(value: string): Buffer {
  return Buffer.from(`${value}\0`, 'utf16le');
}

/** An open handle to one job object. A call Windows refuses throws, naming the call. */
export class WindowsJob {
  private open = true;

  private constructor(private readonly handle: bigint) {}

  /** A new job, unnamed unless another process must find it. */
  static create(name?: string): WindowsJob {
    const handle = native().CreateJobObjectW(null, name === undefined ? null : wideString(name));
    if (handle === 0n) throw new Error('CreateJobObjectW failed');
    return new WindowsJob(handle);
  }

  /** The existing job `name`, to query and terminate; undefined when it cannot be opened. */
  static openNamed(name: string): WindowsJob | undefined {
    const access = JOB_OBJECT_QUERY | JOB_OBJECT_TERMINATE;
    const handle = native().OpenJobObjectW(access, 0, wideString(name));
    return handle === 0n ? undefined : new WindowsJob(handle);
  }

  /** Whether every member ends when the last handle to the job closes. A new job's do not. */
  killOnClose(enabled = true): void {
    const limits = Buffer.alloc(EXTENDED_LIMIT_INFO_BYTES);
    limits.writeUInt32LE(enabled ? JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE : 0, LIMIT_FLAGS_OFFSET);
    const set = native().SetInformationJobObject(
      this.handle,
      JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
      ptr(limits),
      limits.length
    );
    if (set === 0) throw new Error('SetInformationJobObject failed');
  }

  assignSelf(): void {
    this.assignHandle(native().GetCurrentProcess());
  }

  /** Put the process `pid` in the job. The caller holds the PID: a child it has not seen exit. */
  assign(pid: number): void {
    const k = native();
    const member = k.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
    if (member === 0n) throw new Error('OpenProcess failed');
    try {
      this.assignHandle(member);
    } finally {
      k.CloseHandle(member);
    }
  }

  private assignHandle(member: bigint): void {
    if (native().AssignProcessToJobObject(this.handle, member) === 0)
      throw new Error('AssignProcessToJobObject failed');
  }

  private query(information: number, bytes: number): Buffer {
    const info = Buffer.alloc(bytes);
    const k = native();
    if (k.QueryInformationJobObject(this.handle, information, ptr(info), bytes, null) === 0)
      throw new Error('QueryInformationJobObject failed');
    return info;
  }

  private activeProcesses(): number {
    const info = this.query(JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION, ACCOUNTING_INFO_BYTES);
    return info.readUInt32LE(ACTIVE_PROCESSES_OFFSET);
  }

  /** The PIDs of the running members. */
  pids(): number[] {
    const bytes = PROCESS_IDS_OFFSET + MAX_LISTED_PROCESSES * PROCESS_ID_BYTES;
    const info = this.query(JOB_OBJECT_BASIC_PROCESS_ID_LIST, bytes);
    return Array.from({ length: info.readUInt32LE(4) }, (_, i) =>
      Number(info.readBigUInt64LE(PROCESS_IDS_OFFSET + i * PROCESS_ID_BYTES))
    );
  }

  /**
   * End every member and return once the job holds none. Throws when that cannot be shown
   * within `timeoutMs`; running out is a failure, never proof that anything died.
   */
  async endAll(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    // A member that was mid-spawn adds a member after a terminate, so terminate again
    // while any remain. A failed call is kept only as evidence; the count is the proof.
    let refused = '';
    for (;;) {
      if (native().TerminateJobObject(this.handle, TERMINATED_EXIT_CODE) === 0)
        refused = ' (TerminateJobObject failed)';
      const active = this.activeProcesses();
      if (active === 0) return;
      if (Date.now() >= deadline)
        throw new Error(`${String(active)} processes in the job are still running${refused}`);
      await new Promise<void>(resolve => setTimeout(resolve, END_POLL_MS));
    }
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    native().CloseHandle(this.handle);
  }
}

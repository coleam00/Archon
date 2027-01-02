import { tellOperator } from '@archon/paths/operator-warning';
import { dlopen, FFIType } from 'bun:ffi';
import { createLogger } from '@archon/paths';

const PROCESS_DUP_HANDLE = 0x0040;
const DUPLICATE_SAME_ACCESS = 0x0002;

type Native = ReturnType<typeof openNative>;

function openNative() {
  // Handles are u64, as in core's windows-run-job.ts; a null handle is `0n`.
  const user32 = dlopen('user32.dll', {
    GetThreadDesktop: { args: [FFIType.u32], returns: FFIType.u64 },
  }).symbols;
  const kernel32 = dlopen('kernel32.dll', {
    GetCurrentThreadId: { args: [], returns: FFIType.u32 },
    GetCurrentProcess: { args: [], returns: FFIType.u64 },
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.u64 },
    DuplicateHandle: {
      args: [
        FFIType.u64,
        FFIType.u64,
        FFIType.u64,
        FFIType.ptr,
        FFIType.u32,
        FFIType.i32,
        FFIType.u32,
      ],
      returns: FFIType.i32,
    },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
  }).symbols;
  return { user32, kernel32 };
}

let native: Native | undefined;

function duplicateDesktopInto(pid: number): void {
  native ??= openNative();
  const { user32, kernel32 } = native;
  // Owned by this thread, so it is not closed here.
  const desktop = user32.GetThreadDesktop(kernel32.GetCurrentThreadId());
  if (desktop === 0n) throw new Error('GetThreadDesktop failed');
  const target = kernel32.OpenProcess(PROCESS_DUP_HANDLE, 0, pid);
  if (target === 0n) throw new Error('OpenProcess failed');
  try {
    // No address for the new handle: the child never uses it, and Windows closes it when the
    // child exits.
    const duplicated = kernel32.DuplicateHandle(
      kernel32.GetCurrentProcess(),
      desktop,
      target,
      null,
      0,
      0,
      DUPLICATE_SAME_ACCESS
    );
    if (duplicated === 0) throw new Error('DuplicateHandle failed');
  } finally {
    kernel32.CloseHandle(target);
  }
}

/**
 * Give a detached child a handle to the desktop this process runs on, so the desktop lives at
 * least as long as the child. Call it for every detached Archon process, right after the spawn.
 *
 * Windows destroys a desktop when its last handle closes, and every program started on it
 * after that dies at startup: Git Bash and git exit 66 with no output (#6735). A schedule tick
 * runs on a desktop of its own (`triggers/windows-hidden-desktop.ts`), and the run outlives
 * the processes that started it. The child cannot open the desktop itself, because its parent
 * may exit before the child runs any code. It cannot inherit a handle either: since 1.5.0, Bun
 * passes a child only its stdio handles.
 *
 * The child has already started, so a failure is logged and not thrown. Only a child on a
 * desktop that ends before it does is affected.
 */
export function keepDesktopForDetachedChild(pid: number | undefined): void {
  // No pid: nothing started, which the caller reports.
  if (process.platform !== 'win32' || pid === undefined) return;
  try {
    duplicateDesktopInto(pid);
  } catch (error) {
    createLogger('cli.windows-desktop-handoff').warn(
      { err: error as Error, pid },
      'cli.detached_child_desktop_handoff_failed'
    );
    tellOperator(
      `The started process could not keep the schedule's desktop, so its programs may fail once this command ends: ${(error as Error).message}`
    );
  }
}

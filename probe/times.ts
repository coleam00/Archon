// Probe: what GetProcessTimes returns through bun:ffi for this process.
import { dlopen, FFIType, ptr } from 'bun:ffi';

const k = dlopen('kernel32.dll', {
  OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.u64 },
  GetProcessTimes: { args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  GetLastError: { args: [], returns: FFIType.u32 },
  CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
}).symbols;
const handle = k.OpenProcess(0x1000, 0, process.pid);
console.log(`handle=${String(handle)} type=${typeof handle}`);
const times = Buffer.alloc(32);
const ok = k.GetProcessTimes(handle, ptr(times), ptr(times.subarray(8)), ptr(times.subarray(16)), ptr(times.subarray(24)));
console.log(`ok=${ok} lastError=${k.GetLastError()} raw=${times.toString('hex')}`);
console.log(`ptr(times)=${ptr(times)} ptr(sub8)=${ptr(times.subarray(8))}`);
const a = new BigUint64Array(4);
const ok2 = k.GetProcessTimes(handle, ptr(a), ptr(a, 8), ptr(a, 16), ptr(a, 24));
console.log(`typed: ok=${ok2} values=${[...a].join(',')}`);
const ms = Date.now();
console.log(`expected creation near ${(BigInt(ms) + 11_644_473_600_000n) * 10_000n}`);
k.CloseHandle(handle);

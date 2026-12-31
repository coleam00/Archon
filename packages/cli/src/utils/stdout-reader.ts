/**
 * Notice that nobody reads this process's stdout any more, without writing to it. A stream that
 * has nothing to say would otherwise outlive its reader: a closed pipe shows only on a write.
 *
 * `poll()` reports it on macOS and Linux. An empty write does not on Linux, where it succeeds on
 * a closed pipe. On Windows we know no check that is safe: an empty write there can reach the
 * reader as the end of the stream. So there a stream ends at its next line, which the docs say.
 */
import { dlopen, FFIType } from 'bun:ffi';
import { createLogger } from '@archon/paths';

const CHECK_INTERVAL_MS = 2000;
const STDOUT_FD = 1;
const POLLOUT = 0x4;
/**
 * macOS sets the second for a closed pipe, Linux the first. No other bit counts: macOS answers
 * POLLNVAL for `/dev/null`, which is a valid place to send output.
 */
const READER_GONE = 0x8 /* POLLERR */ | 0x10; /* POLLHUP */

/** Loaded on first use, not at import: most commands never need it. */
function loadPoll(): ((fds: Int16Array) => void) | undefined {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return undefined;
  const mac = process.platform === 'darwin';
  try {
    const { symbols } = dlopen(mac ? 'libSystem.B.dylib' : 'libc.so.6', {
      poll: {
        // `nfds_t` is an unsigned int on macOS and an unsigned long on Linux.
        args: [FFIType.ptr, mac ? FFIType.u32 : FFIType.u64, FFIType.i32],
        returns: FFIType.i32,
      },
    });
    return fds => {
      symbols.poll(fds, 1, 0);
    };
  } catch (error) {
    // The stream still ends at its next write, as on Windows.
    createLogger('cli.stdout-reader').debug({ err: error as Error }, 'cli.stdout_poll_unavailable');
    return undefined;
  }
}

/** Call `gone` once stdout has no reader. Returns a stop. */
export function onStdoutReaderGone(gone: () => void): () => void {
  const poll = loadPoll();
  if (poll === undefined) return () => undefined;
  // One `struct pollfd`: an int `fd`, then the shorts `events` and `revents`.
  const pollfd = new Int16Array(4);
  new Int32Array(pollfd.buffer)[0] = STDOUT_FD;
  pollfd[2] = POLLOUT;
  const timer = setInterval(() => {
    poll(pollfd);
    if (((pollfd[3] ?? 0) & READER_GONE) === 0) return;
    clearInterval(timer);
    gone();
  }, CHECK_INTERVAL_MS);
  return () => {
    clearInterval(timer);
  };
}

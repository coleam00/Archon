import { rmSync } from 'node:fs';
import { createServer, type Server, Socket } from 'node:net';
import {
  PREPARATION_HEADER,
  TERMINATE_READY,
  PREPARATION_TIMEOUT_MS,
  readPreparationFrame,
  writeOwnerPreparation,
  type PrepareRunOwnerTermination,
  type RunOwnerPreparedStop,
  type RunOwnerTerminationPreparation,
} from './run-owner-preparation';
import type { RunOwnerLease } from '@archon/workflows/store';
import {
  createOwnerLock,
  endpointHolder,
  isNodeError,
  provesNoListener,
  releaseOwnerLock,
  runLiveOwnerLockPath,
  runLiveOwnerPath,
  type EndpointHolder,
} from './run-owner-endpoint';
import { currentWindowsRunJob } from './windows-run-job';

export { runLiveOwnerPath } from './run-owner-endpoint';

/** Idle lifetime for a connection that has not completed an owner handshake. */
export const RUN_LIVE_OWNER_IPC_TIMEOUT_MS = 2_000;

const WATCH_REQUEST = 'watch\n';
const WATCH_READY = 'watching\n';
const OWNER_ATTENTION = 'attention\n';
const CONTROL_HANDOFF = 'control_handoff\n';
const STOP_REQUEST = 'stop\n';
const TERMINATE_REQUEST = 'terminate\n';
/**
 * How long `close` waits for a controller holding a stop lease to release it before
 * dropping the lease. A committed lease has no lifetime of its own: it lasts while both
 * ends hold the connection open, because a stop can wait seconds terminating and
 * confirming the tree with nothing to send (#3516). This bounds only the owner's own
 * shutdown.
 */
const OWNER_CLOSE_WAIT_MS = 10_000;
const STARTUP_RECHECK_MS = 50;
/**
 * How often, and how far apart, a stop request asks again after its connection was dropped.
 * A run's row can read `paused` or finished a few milliseconds before its owner has closed,
 * and a closing owner drops connections. This bounds only how long we keep asking: when it
 * runs out the answer is still `unproven`, never absence.
 */
const DROPPED_STOP_RETRIES = 10;
const DROPPED_STOP_RETRY_MS = 50;
const MAX_MESSAGE_BYTES = 256;

export interface RunLiveOwnerOptions {
  /** Enables the detached CLI's active-stop lease. Other owners only publish liveness. */
  detachedProcessPid?: number;
}

export interface RunLiveOwner {
  /** Proof for the store that this process holds the endpoint; required to resume a `running` run. */
  readonly lease: RunOwnerLease;
  /** Ring attached waiters, close the endpoint, and release its exact-run lock. */
  close(): Promise<void>;
  /** True only while a detached controller holds a stop lease. */
  isStopRequested(): boolean;
  registerTerminationPreparation(prepare: PrepareRunOwnerTermination): () => void;
}

/**
 * What a process that executes exactly one run supplies to the start or resume that executes
 * it. A server supplies neither: its process hosts many runs.
 */
export interface OwnedRunHooks {
  /**
   * Called once this process holds the run's exact live-owner lock, before the engine
   * claims the run. Returns the release, called once the execution settles or is refused. The
   * CLI settles the owned run on a graceful signal here, with process-wide handlers.
   */
  guardOwnedRun?: (owned: {
    runId: string;
    liveOwner: RunLiveOwner;
    /** The claim of this execution; undefined until the engine admits it. */
    getExecutionClaim: () => string | null | undefined;
  }) => () => void;
  /**
   * The PID of a detached process that leads its own process group. Registering it lets
   * `archon workflow cancel` terminate that tree.
   */
  detachedProcessPid?: number;
}

export type RunLiveOwnerWatchEvent = 'attention' | 'control_handoff' | 'disconnected';

export interface RunLiveOwnerWatch {
  unsubscribe(): void;
}

export type RunLiveOwnerWatchResult =
  { kind: 'attached'; handle: RunLiveOwnerWatch } | { kind: 'unreachable' } | { kind: 'unproven' };

export interface RunLiveOwnerStopLease {
  readonly pid: number;
  /** The Windows job object holding the owner's process tree, as the owner reported it. */
  readonly windowsJob: string | undefined;
  /** Commit the lease before the caller starts terminating the process tree. */
  commit(): Promise<RunOwnerPreparedStop | undefined>;
  release(): void;
  isLive(): boolean;
}

type StopResponse =
  { kind: 'unsupported' } | { kind: 'detached'; pid: number; windowsJob?: string };

/**
 * Why a stop request got no termination lease.
 *
 * - `unreachable`: nothing accepted the connection, so no owner answered on this host.
 * - `not_detached`: a live owner answered, but it is not a detached CLI process.
 * - `unproven`: something holds the endpoint but did not complete the handshake.
 *
 * Only `unreachable` is an absence of an owner; the other two are a live endpoint.
 */
export type RunLiveOwnerStopRefusal = 'unreachable' | 'not_detached' | 'unproven';

export class RunLiveOwnerStopUnavailableError extends Error {
  constructor(
    readonly runId: string,
    readonly detail: string,
    readonly reason: RunLiveOwnerStopRefusal
  ) {
    super(`Run ${runId} has no live detached owner: ${detail}`);
    this.name = 'RunLiveOwnerStopUnavailableError';
  }
}

/** The endpoint dropped or refused the connection without proving absence: worth asking again. */
class OwnerDroppedStopRequestError extends RunLiveOwnerStopUnavailableError {
  constructor(runId: string, detail: string) {
    super(runId, detail, 'unproven');
  }
}

/** Connect errors a closing owner causes; it stops listening before it removes its socket. */
const DROPPED_CONNECT_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE']);

/**
 * Another live process already owns this run's endpoint, or cannot be ruled out because the
 * endpoint exists and did not answer in time. Thrown where ownership is claimed, so a caller that raced another owner can stop instead of dying on a
 * string it had to match.
 */
export class RunLiveOwnerAlreadyOwnedError extends Error {
  constructor(
    readonly runId: string,
    readonly endpointPath: string
  ) {
    super(`Run live-owner endpoint is already owned: ${endpointPath}`);
    this.name = 'RunLiveOwnerAlreadyOwnedError';
  }
}

/** Runs whose live-owner endpoint this process published and has not closed yet. */
const ownedByThisProcess = new Set<string>();

/**
 * True while this process owns execution of `runId`: it published the run's live-owner
 * endpoint and has not closed it. Lets a server tell a run it executes itself, which it
 * asks to stop through a stop request, from one another process owns.
 */
export function isRunOwnedByThisProcess(runId: string): boolean {
  return ownedByThisProcess.has(runId);
}

/**
 * What a probe of a run's endpoint on this host proves: `answers`, a process owns the run;
 * `absent`, nothing listens there; `unproven`, it did not answer in time or failed in a way
 * that leaves an owner possible. Only `absent` may be acted on as "no owner".
 */
export type RunOwnerProbe = 'answers' | 'absent' | 'unproven';

/**
 * Probe `runId`'s owner: this process, or whatever accepts a connection at its endpoint. It
 * only proves an owner is listening; stopping one goes through {@link requestRunLiveOwnerStop}.
 */
export async function probeRunOwner(runId: string): Promise<RunOwnerProbe> {
  return isRunOwnedByThisProcess(runId) ? 'answers' : probeRunOwnerEndpoint(runId);
}

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(path);
  });
}

/**
 * Probe the endpoint itself, whichever process holds it; see `RunOwnerProbe`. `socketHolder`
 * replaces what the lock says, for a caller that has just written the lock itself.
 */
export function probeRunOwnerEndpoint(
  runId: string,
  socketHolder?: EndpointHolder
): Promise<RunOwnerProbe> {
  return new Promise(resolve => {
    const socket = new Socket();
    let settled = false;
    const finish = (probe: RunOwnerProbe): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(probe);
    };
    socket.setTimeout(RUN_LIVE_OWNER_IPC_TIMEOUT_MS, () => {
      finish('unproven');
    });
    socket.once('connect', () => {
      finish('answers');
    });
    socket.once('error', error => {
      finish(
        provesNoListener(error, socketHolder ?? endpointHolder(runId)) ? 'absent' : 'unproven'
      );
    });
    socket.connect(runLiveOwnerPath(runId));
  });
}

async function listenWithoutReplacingOwner(
  server: Server,
  runId: string,
  path: string
): Promise<void> {
  try {
    await listen(server, path);
    return;
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'EADDRINUSE' || process.platform === 'win32') {
      throw error;
    }
  }

  // This process holds the lock, which therefore names it and not whoever left the socket.
  if ((await probeRunOwnerEndpoint(runId, 'unnamed')) !== 'absent') {
    throw new RunLiveOwnerAlreadyOwnedError(runId, path);
  }

  // A crashed Unix owner can leave a socket pathname behind. `provesNoListener`
  // decides that, not age.
  rmSync(path, { force: true });
  await listen(server, path);
}

async function acquireOwnerLock(runId: string, endpointPath: string): Promise<number> {
  const lockPath = runLiveOwnerLockPath(runId);
  try {
    return createOwnerLock(lockPath);
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'EEXIST') throw error;
  }

  if ((await probeRunOwnerEndpoint(runId)) !== 'absent') {
    throw new RunLiveOwnerAlreadyOwnedError(runId, endpointPath);
  }
  // The lock is created immediately before listen. Give that startup window one
  // chance to become reachable before treating both paths as crash residue.
  await new Promise<void>(resolve => setTimeout(resolve, STARTUP_RECHECK_MS));
  if ((await probeRunOwnerEndpoint(runId)) !== 'absent') {
    throw new RunLiveOwnerAlreadyOwnedError(runId, endpointPath);
  }

  rmSync(lockPath, { force: true });
  if (process.platform !== 'win32') rmSync(endpointPath, { force: true });
  return createOwnerLock(lockPath);
}

function writeFinalFrame(socket: Socket, frame: string): Promise<void> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve();
    };
    const timer = setTimeout(finish, RUN_LIVE_OWNER_IPC_TIMEOUT_MS);
    socket.end(frame, finish);
    socket.once('error', finish);
    socket.once('close', finish);
  });
}

function stopResponseFrame(response: StopResponse): string {
  return `${JSON.stringify(response)}\n`;
}

/** Publish the exact process entry that currently owns execution of one run. */
export async function startRunLiveOwner(
  runId: string,
  options: RunLiveOwnerOptions = {}
): Promise<RunLiveOwner> {
  if (
    options.detachedProcessPid !== undefined &&
    (!Number.isInteger(options.detachedProcessPid) || options.detachedProcessPid <= 0)
  ) {
    throw new Error(`Invalid detached run-owner PID ${String(options.detachedProcessPid)}`);
  }
  const path = runLiveOwnerPath(runId);
  const lockPath = runLiveOwnerLockPath(runId);
  const lockFd = await acquireOwnerLock(runId, path);
  const sockets = new Set<Socket>();
  const watcherSockets = new Set<Socket>();
  const stopSockets = new Set<Socket>();
  const stopReleaseWaiters = new Set<() => void>();
  let prepare: PrepareRunOwnerTermination | undefined;
  let preparation: RunOwnerTerminationPreparation | undefined;

  const prepareStop = (socket: Socket): void => {
    if (!prepare) {
      socket.write(TERMINATE_READY);
      return;
    }
    try {
      preparation ??= prepare();
      void writeOwnerPreparation(socket, preparation).catch(() => socket.destroy());
    } catch {
      socket.destroy();
    }
  };

  const server = createServer(socket => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    socket.setTimeout(RUN_LIVE_OWNER_IPC_TIMEOUT_MS, () => socket.destroy());
    socket.on('error', () => socket.destroy());

    let request = '';
    let phase: 'request' | 'watching' | 'lease' | 'terminating' = 'request';
    const startWatching = (): void => {
      phase = 'watching';
      watcherSockets.add(socket);
      socket.setTimeout(0);
      socket.write(WATCH_READY);
    };
    const offerStopLease = (detachedProcessPid: number): void => {
      phase = 'lease';
      stopSockets.add(socket);
      socket.setTimeout(RUN_LIVE_OWNER_IPC_TIMEOUT_MS, () => socket.destroy());
      // `JSON.stringify` drops an unclaimed (undefined) job, so POSIX frames carry none.
      socket.write(
        stopResponseFrame({
          kind: 'detached',
          pid: detachedProcessPid,
          windowsJob: currentWindowsRunJob(),
        })
      );
    };
    const beginTermination = (): void => {
      phase = 'terminating';
      socket.setTimeout(0);
      for (const watcher of watcherSockets) watcher.write(CONTROL_HANDOFF);
      prepareStop(socket);
    };
    /** Answer one request frame. False once the socket is finished with. */
    const handleFrame = (frame: string): boolean => {
      if (phase === 'request' && frame === WATCH_REQUEST) {
        startWatching();
        return true;
      }
      if (phase === 'request' && frame === STOP_REQUEST) {
        if (options.detachedProcessPid === undefined) {
          socket.end(stopResponseFrame({ kind: 'unsupported' }));
          return false;
        }
        offerStopLease(options.detachedProcessPid);
        return true;
      }
      if (phase === 'lease' && frame === TERMINATE_REQUEST) {
        beginTermination();
        return true;
      }
      socket.destroy();
      return false;
    };
    socket.on('data', chunk => {
      request += chunk;
      if (Buffer.byteLength(request) > MAX_MESSAGE_BYTES) {
        socket.destroy();
        return;
      }
      let newline = request.indexOf('\n');
      while (newline !== -1) {
        const frame = request.slice(0, newline + 1);
        request = request.slice(newline + 1);
        if (!handleFrame(frame)) return;
        newline = request.indexOf('\n');
      }
    });
    socket.once('close', () => {
      sockets.delete(socket);
      watcherSockets.delete(socket);
      if (stopSockets.delete(socket) && stopSockets.size === 0) {
        preparation?.release();
        preparation = undefined;
        for (const resolve of stopReleaseWaiters) resolve();
        stopReleaseWaiters.clear();
      }
    });
  });
  // Errors after a successful listen make the owner unreachable. The waiter then
  // reports that fact from the endpoint plus the durable row.
  server.on('error', () => undefined);

  try {
    await listenWithoutReplacingOwner(server, runId, path);
  } catch (error) {
    releaseOwnerLock(lockPath, lockFd);
    throw error;
  }
  ownedByThisProcess.add(runId);

  let closePromise: Promise<void> | undefined;
  return {
    // The only mint site: holding the brand means this endpoint was opened for `runId`.
    lease: { runId, isHeld: () => closePromise === undefined } as RunOwnerLease,
    close: async (): Promise<void> => {
      if (closePromise) return closePromise;
      closePromise = (async (): Promise<void> => {
        if (stopSockets.size > 0) {
          await new Promise<void>(resolve => {
            const finish = (): void => {
              clearTimeout(timer);
              stopReleaseWaiters.delete(finish);
              resolve();
            };
            stopReleaseWaiters.add(finish);
            const timer = setTimeout(() => {
              for (const socket of stopSockets) socket.destroy();
              finish();
            }, OWNER_CLOSE_WAIT_MS);
          });
        }
        await Promise.all(
          [...watcherSockets].map(socket => writeFinalFrame(socket, OWNER_ATTENTION))
        );
        for (const socket of sockets) socket.destroy();
        if (server.listening) {
          await new Promise<void>(resolve =>
            server.close(() => {
              resolve();
            })
          );
        }
        ownedByThisProcess.delete(runId);
        if (process.platform !== 'win32') rmSync(path, { force: true });
        releaseOwnerLock(lockPath, lockFd);
      })();
      return closePromise;
    },
    isStopRequested: (): boolean => stopSockets.size > 0,
    registerTerminationPreparation: hook => {
      if (prepare) throw new Error('Run owner already has a termination preparation hook');
      prepare = hook;
      return () => {
        if (prepare !== hook) return;
        prepare = undefined;
        preparation?.release();
        preparation = undefined;
      };
    },
  };
}

/** Acquire an owner for exactly the lifetime of one execution claim. */
export async function withRunLiveOwner<T>(
  runId: string,
  options: RunLiveOwnerOptions,
  body: (owner: RunLiveOwner) => Promise<T>
): Promise<T> {
  const owner = await startRunLiveOwner(runId, options);
  try {
    return await body(owner);
  } finally {
    await owner.close();
  }
}

/**
 * Attach to a live owner. Only `provesNoListener` makes it unreachable;
 * an incomplete handshake leaves ownership unproven. Attached disconnects are observable.
 */
export function watchRunLiveOwner(
  runId: string,
  onEvent: (event: RunLiveOwnerWatchEvent) => void
): Promise<RunLiveOwnerWatchResult> {
  const path = runLiveOwnerPath(runId);
  return new Promise(resolve => {
    const socket = new Socket();
    let response = '';
    let attached = false;
    let settled = false;
    let unsubscribed = false;
    let terminalFrame = false;
    let disconnectReported = false;

    const unavailable = (kind: 'unreachable' | 'unproven' = 'unproven'): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ kind });
    };
    const disconnected = (): void => {
      if (attached && !unsubscribed && !terminalFrame && !disconnectReported) {
        disconnectReported = true;
        onEvent('disconnected');
      } else unavailable();
    };

    socket.setEncoding('utf8');
    socket.setTimeout(RUN_LIVE_OWNER_IPC_TIMEOUT_MS, () => {
      unavailable();
    });
    socket.once('error', error => {
      if (attached) disconnected();
      else unavailable(provesNoListener(error, endpointHolder(runId)) ? 'unreachable' : 'unproven');
    });
    socket.once('end', disconnected);
    socket.once('close', disconnected);
    socket.once('connect', () => socket.write(WATCH_REQUEST));
    socket.on('data', chunk => {
      response += chunk;
      if (Buffer.byteLength(response) > MAX_MESSAGE_BYTES) {
        unavailable();
        return;
      }
      let newline = response.indexOf('\n');
      while (newline !== -1) {
        const frame = response.slice(0, newline + 1);
        response = response.slice(newline + 1);
        if (!attached) {
          if (frame !== WATCH_READY) {
            unavailable();
            return;
          }
          attached = true;
          settled = true;
          socket.setTimeout(0);
          resolve({
            kind: 'attached',
            handle: {
              unsubscribe: (): void => {
                if (unsubscribed) return;
                unsubscribed = true;
                socket.destroy();
              },
            },
          });
        } else if (frame === OWNER_ATTENTION) {
          terminalFrame = true;
          onEvent('attention');
        } else if (frame === CONTROL_HANDOFF) {
          onEvent('control_handoff');
        } else {
          socket.destroy();
          return;
        }
        newline = response.indexOf('\n');
      }
    });
    socket.connect(path);
  });
}

function parseStopResponse(runId: string, raw: string): StopResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RunLiveOwnerStopUnavailableError(
      runId,
      'owner returned an invalid response',
      'unproven'
    );
  }
  if (typeof parsed !== 'object' || parsed === null || !('kind' in parsed)) {
    throw new RunLiveOwnerStopUnavailableError(
      runId,
      'owner returned an invalid response',
      'unproven'
    );
  }
  if (parsed.kind === 'unsupported') {
    return { kind: 'unsupported' };
  }
  if (parsed.kind !== 'detached') {
    throw new RunLiveOwnerStopUnavailableError(
      runId,
      'owner returned an invalid response',
      'unproven'
    );
  }
  if (
    !('pid' in parsed) ||
    typeof parsed.pid !== 'number' ||
    !Number.isInteger(parsed.pid) ||
    parsed.pid <= 0
  ) {
    throw new RunLiveOwnerStopUnavailableError(runId, 'owner returned an invalid PID', 'unproven');
  }
  if (!('windowsJob' in parsed)) return { kind: 'detached', pid: parsed.pid };
  if (typeof parsed.windowsJob !== 'string' || parsed.windowsJob === '') {
    throw new RunLiveOwnerStopUnavailableError(
      runId,
      'owner returned an invalid response',
      'unproven'
    );
  }
  return { kind: 'detached', pid: parsed.pid, windowsJob: parsed.windowsJob };
}

/**
 * Ask the exact-run owner for the detached process's termination lease. A dropped connection
 * is not an answer: an owner that is closing drops it, and so can a live one. So it asks
 * again, a bounded number of times, and the last answer is the result.
 */
export async function requestRunLiveOwnerStop(runId: string): Promise<RunLiveOwnerStopLease> {
  for (let retriesLeft = DROPPED_STOP_RETRIES; ; retriesLeft--) {
    try {
      return await askRunLiveOwnerToStop(runId);
    } catch (error) {
      if (!(error instanceof OwnerDroppedStopRequestError) || retriesLeft === 0) throw error;
    }
    await new Promise<void>(resolve => setTimeout(resolve, DROPPED_STOP_RETRY_MS));
  }
}

/** One stop request; see {@link requestRunLiveOwnerStop}. */
function askRunLiveOwnerToStop(runId: string): Promise<RunLiveOwnerStopLease> {
  const path = runLiveOwnerPath(runId);
  return new Promise((resolve, reject) => {
    const socket = new Socket();
    let response = '';
    let settled = false;
    let connected = false;
    const fail = (error: RunLiveOwnerStopUnavailableError): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(error);
    };
    const onEnd = (): void => {
      fail(new OwnerDroppedStopRequestError(runId, 'owner ended before identifying itself'));
    };
    const onClose = (): void => {
      fail(new OwnerDroppedStopRequestError(runId, 'owner closed before identifying itself'));
    };

    socket.setEncoding('utf8');
    socket.setTimeout(RUN_LIVE_OWNER_IPC_TIMEOUT_MS, () => {
      fail(new RunLiveOwnerStopUnavailableError(runId, 'owner did not respond', 'unproven'));
    });
    socket.once('error', error => {
      const code = (error as NodeJS.ErrnoException).code;
      const detail = code ?? error.message;
      if (!connected && provesNoListener(error, endpointHolder(runId))) {
        fail(new RunLiveOwnerStopUnavailableError(runId, detail, 'unreachable'));
      } else if (connected || (code !== undefined && DROPPED_CONNECT_CODES.has(code))) {
        fail(new OwnerDroppedStopRequestError(runId, detail));
      } else {
        fail(new RunLiveOwnerStopUnavailableError(runId, detail, 'unproven'));
      }
    });
    socket.once('end', onEnd);
    socket.once('close', onClose);
    socket.once('connect', () => {
      connected = true;
      socket.write(STOP_REQUEST);
    });
    socket.on('data', chunk => {
      if (settled) return;
      response += chunk;
      if (Buffer.byteLength(response) > MAX_MESSAGE_BYTES) {
        fail(
          new RunLiveOwnerStopUnavailableError(
            runId,
            'owner response exceeded its size limit',
            'unproven'
          )
        );
        return;
      }
      const newline = response.indexOf('\n');
      if (newline === -1) return;
      try {
        const stopResponse = parseStopResponse(runId, response.slice(0, newline));
        if (stopResponse.kind === 'unsupported') {
          throw new RunLiveOwnerStopUnavailableError(
            runId,
            'the live owner is not a detached CLI',
            'not_detached'
          );
        }
        settled = true;
        socket.off('end', onEnd);
        socket.off('close', onClose);
        socket.setTimeout(0);
        let released = false;
        let committed = false;
        const release = (): void => {
          if (released) return;
          released = true;
          socket.destroy();
        };
        resolve({
          pid: stopResponse.pid,
          windowsJob: stopResponse.windowsJob,
          commit: async (): Promise<RunOwnerPreparedStop | undefined> => {
            if (committed) throw new Error('Run termination lease is already committed');
            if (released || socket.destroyed || socket.readableEnded) {
              throw new Error('Run owner ended before termination started');
            }
            committed = true;
            return new Promise<RunOwnerPreparedStop | undefined>((ready, rejectReady) => {
              let acknowledgement = '';
              let report: RunOwnerPreparedStop | undefined;
              const cleanup = (): void => {
                socket.off('data', onData);
                socket.off('error', onError);
                socket.off('end', onLeaseEnd);
                socket.off('close', onLeaseClose);
                socket.off('timeout', onTimeout);
              };
              const failReady = (error: Error): void => {
                cleanup();
                rejectReady(error);
              };
              const onData = (data: string): void => {
                acknowledgement += data;
                let newline = acknowledgement.indexOf('\n');
                try {
                  while (newline !== -1) {
                    const frame = acknowledgement.slice(0, newline + 1);
                    acknowledgement = acknowledgement.slice(newline + 1);
                    if (Buffer.byteLength(frame) > MAX_MESSAGE_BYTES)
                      throw new Error('Run owner acknowledgement exceeded its size limit');
                    if (frame === TERMINATE_READY) {
                      cleanup();
                      socket.setTimeout(0);
                      ready(report);
                      return;
                    }
                    if (frame === PREPARATION_HEADER && !report) {
                      report = { groups: [], warnings: [] };
                      socket.setTimeout(PREPARATION_TIMEOUT_MS);
                    } else if (report) readPreparationFrame(frame, report);
                    else throw new Error('Run owner returned an invalid acknowledgement');
                    newline = acknowledgement.indexOf('\n');
                  }
                  if (Buffer.byteLength(acknowledgement) > MAX_MESSAGE_BYTES)
                    throw new Error('Run owner acknowledgement exceeded its size limit');
                } catch (error) {
                  failReady(error instanceof Error ? error : new Error(String(error)));
                }
              };
              const onError = (error: Error): void => {
                failReady(error);
              };
              const onLeaseEnd = (): void => {
                failReady(new Error('Run owner ended before committing termination'));
              };
              const onLeaseClose = (): void => {
                failReady(new Error('Run owner closed before committing termination'));
              };
              const onTimeout = (): void => {
                failReady(new Error('Run owner did not commit the termination lease'));
              };
              socket.on('data', onData);
              socket.once('error', onError);
              socket.once('end', onLeaseEnd);
              socket.once('close', onLeaseClose);
              socket.once('timeout', onTimeout);
              socket.setTimeout(RUN_LIVE_OWNER_IPC_TIMEOUT_MS);
              socket.write(TERMINATE_REQUEST, error => {
                if (error) failReady(error);
              });
            });
          },
          release,
          isLive: (): boolean => !released && !socket.destroyed,
        });
      } catch (error) {
        socket.destroy();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.connect(path);
  });
}

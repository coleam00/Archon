import { createLogger } from '@archon/paths';
import type { ExtensionError } from '@earendil-works/pi-coding-agent';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('provider.pi.extension-error-broker');
  return cachedLog;
}

export interface PiExtensionTurn {
  onError(listener: (error: Error) => void): () => void;
  report(error: Error, extensionPath: string, evidence?: string): void;
  reportStructured(error: ExtensionError): void;
  throwIfFailed(): void;
  /** End process-error attribution before a successful terminal result becomes visible. */
  stopAccepting(): void;
  close(): void;
}

const failureEvidence = new WeakMap<Error, string>();

/** The process's one turn, while it still accepts process errors. */
let activeTurn: { turn: PiExtensionTurn; extensionPaths: readonly string[] } | undefined;

// Pi's crash-log.findExtensionStackMatches is the reference; its matcher is not
// exported through the SDK. Normalize here without importing Pi at startup.
function normalizeStackPath(value: string): string {
  return value
    .replace(/\\/g, '/')
    .replace(/file:\/\/([^\s)]+)/gi, (_url, pathname: string) => {
      const location = /:\d+(?::\d+)?$/.exec(pathname)?.[0] ?? '';
      let path = pathname.slice(0, pathname.length - location.length);
      try {
        path = decodeURIComponent(path);
      } catch {
        // Some stack URLs contain a literal, unescaped percent sign.
      }
      return path.replace(/^\/(?=[a-z]:\/)/i, '') + location;
    })
    .replace(/\b[A-Z](?=:\/)/g, drive => drive.toLowerCase());
}

/**
 * A frame names a path only where the path ends: at its line/column, a closing paren,
 * whitespace, the frame end, or a `/` into a directory extension. A bare substring
 * would let `/x/ext.ts` claim a frame in `/x/ext.tsx`.
 */
function frameNamesPath(frame: string, path: string): boolean {
  for (let index = frame.indexOf(path); index !== -1; index = frame.indexOf(path, index + 1)) {
    const next = frame.charAt(index + path.length);
    if (next === '' || next === ':' || next === ')' || next === '/' || next.trim() === '') {
      return true;
    }
  }
  return false;
}

function matchingExtensionPath(
  error: Error,
  extensionPaths: readonly string[]
): string | undefined {
  const stackFrames = error.stack?.split('\n').slice(1).map(normalizeStackPath);
  if (!stackFrames) return undefined;
  return extensionPaths.find(path => {
    const normalizedPath = normalizeStackPath(path);
    return stackFrames.some(frame => frameNamesPath(frame, normalizedPath));
  });
}

/** Start the process's extension-enabled Pi turn. */
export function beginPiExtensionTurn(extensionPaths: readonly string[]): PiExtensionTurn {
  let failed: Error | undefined;
  let closed = false;
  const listeners = new Set<(error: Error) => void>();

  const report = (
    error: Error,
    extensionPath: string,
    evidence = error.stack ?? error.message
  ): void => {
    failureEvidence.set(error, evidence);
    getLog().error({ err: error, extensionPath }, 'pi.extension_turn_failed');
    if (failed) return;
    failed = error;
    for (const listener of listeners) listener(error);
  };

  const turn: PiExtensionTurn = {
    onError(listener) {
      if (failed) listener(failed);
      else listeners.add(listener);
      return () => listeners.delete(listener);
    },
    report,
    reportStructured(extensionError) {
      const error = new Error(
        `Pi extension '${extensionError.extensionPath}' failed during '${extensionError.event}': ${extensionError.error}`
      );
      if (extensionError.stack) error.stack = extensionError.stack;
      const evidence = extensionError.stack
        ? `${error.message}\n${extensionError.stack}`
        : error.message;
      report(error, extensionError.extensionPath, evidence);
    },
    throwIfFailed() {
      if (failed) throw failed;
    },
    stopAccepting() {
      if (activeTurn?.turn === turn) activeTurn = undefined;
    },
    close() {
      if (closed) return;
      closed = true;
      listeners.clear();
      turn.stopAccepting();
    },
  };

  activeTurn = { turn, extensionPaths };
  return turn;
}

/**
 * Report a process error to the turn only when its stack contains a loaded extension path.
 * Returning false leaves the process owner responsible for the fatal fallback.
 */
export function claimPiExtensionProcessError(reason: unknown): boolean {
  if (!(reason instanceof Error) || !activeTurn) return false;
  const extensionPath = matchingExtensionPath(reason, activeTurn.extensionPaths);
  if (!extensionPath) return false;
  activeTurn.turn.report(reason, extensionPath);
  return true;
}

/** Failure evidence for errors the broker attributed to a Pi extension. */
export function piExtensionFailureEvidence(error: Error): string | undefined {
  return failureEvidence.get(error);
}

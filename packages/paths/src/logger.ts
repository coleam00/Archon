/**
 * Structured logging utility built on Pino
 *
 * Usage:
 *   import { createLogger } from '@archon/paths';
 *   const log = createLogger('orchestrator');
 *   log.info({ conversationId }, 'session_started');
 *   log.error({ err, conversationId }, 'session_failed');
 *
 * Log levels (standard Pino levels):
 *   fatal  (60) - Process cannot continue
 *   error  (50) - Failures needing immediate attention
 *   warn   (40) - Degraded behavior, fallbacks
 *   info   (30) - Key user-visible events (DEFAULT)
 *   debug  (20) - Internal details, tool calls, state transitions
 *   trace  (10) - Fine-grained diagnostic output
 *   silent      - Disables all logging (used by the CLI in --json mode so no
 *                 log line can interleave with the machine-readable payload)
 *
 * Configuration:
 *   LOG_LEVEL env var (including one set by an Archon .env file, applied by
 *   applyEnvLogLevel() once the files load) or setLogLevel() at startup
 *   stdout by default; setLogDestination('stderr') moves every logger there
 *   Pretty-printed when the destination is a TTY and NODE_ENV !== 'production'
 *   Newline-delimited JSON otherwise (piped, redirected, or production)
 *
 * Every line is masked by `redactLogLine` before it is written, so a registered
 * token, a secret env value or a URL's credentials never reach a log, whatever the calling
 * code logged.
 */

import pino from 'pino';
import type { DestinationStream, Logger } from 'pino';
import pretty from 'pino-pretty';
import { redactLogLine } from './credential-redaction';
import { serializeLoggedError } from './log-error-serializer';

export type { Logger } from 'pino';

// 'silent' is Pino's built-in level that disables all output. The CLI uses it
// in --json mode to keep stdout to exactly the JSON payload.
const VALID_LEVELS = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

function getInitialLevel(): string {
  const envLevel = process.env.LOG_LEVEL?.toLowerCase();
  if (envLevel) {
    if (VALID_LEVELS.has(envLevel)) {
      return envLevel;
    }
    // Warn via console since the logger itself isn't configured yet
    console.warn(
      `[logger] Invalid LOG_LEVEL '${process.env.LOG_LEVEL}'. ` +
        `Valid levels: ${[...VALID_LEVELS].join(', ')}. Falling back to 'info'.`
    );
  }
  return 'info';
}

export type LogDestination = 'stdout' | 'stderr';

let destination: LogDestination = 'stdout';
/** Receives each log line and the stream it would have been written to. */
type LogSink = (line: string, destination: LogDestination) => void;
let logSink: LogSink | undefined;

/** Send every log line to `sink` instead of the stream; returns the sink it replaced. */
export function setLogSink(sink: LogSink | undefined): LogSink | undefined {
  const previous = logSink;
  logSink = sink;
  return previous;
}
const streams: Partial<Record<LogDestination, DestinationStream>> = {};

/**
 * Build the stream for one destination.
 *
 * Uses `pino-pretty` as a **destination stream** (not a worker-thread transport)
 * when that destination is a TTY and NODE_ENV !== 'production'. Running
 * pino-pretty as a destination stream keeps the formatter on the main thread,
 * which avoids the `require.resolve('pino-pretty')` lookup that crashes inside
 * Bun's `/$bunfs/` virtual filesystem in compiled binaries (see GitHub issue
 * #960 / #979).
 *
 * The same code path runs in dev and compiled binaries — no environment
 * detection required.
 */
function buildStream(target: LogDestination): DestinationStream {
  const fd = target === 'stdout' ? 1 : 2;
  const isTTY = target === 'stdout' ? process.stdout.isTTY : process.stderr.isTTY;

  if (isTTY && process.env.NODE_ENV !== 'production') {
    try {
      return pretty({
        colorize: true,
        levelFirst: true,
        translateTime: 'SYS:standard',
        ignore: 'pid,hostname',
        destination: fd,
      });
    } catch (err) {
      // pino-pretty failed to initialize (missing peer, broken TTY descriptor,
      // or incompatible runtime). Fall back to plain JSON so logging keeps
      // working instead of crashing the process on its first log line.
      console.warn(
        `[logger] pino-pretty failed to initialize, falling back to JSON output: ${(err as Error).message}`
      );
    }
  }

  // The process stream, not `pino.destination(fd)`: it is what pino picks by
  // default under Bun, and it keeps log lines in order with `console` output
  // written to the same stream.
  return target === 'stdout' ? process.stdout : process.stderr;
}

/**
 * Build the root Pino logger.
 *
 * Child loggers share the root's stream, and modules create them at import
 * time, before the CLI has parsed its arguments. So the destination is resolved
 * on each write rather than when the logger is built, and each destination's
 * stream is built on its first write.
 */
function buildLogger(): Logger {
  return pino(
    { level: getInitialLevel(), serializers: { err: serializeLoggedError } },
    {
      write(line: string): void {
        const safe = redactLogLine(line);
        if (logSink) {
          logSink(safe, destination);
          return;
        }
        const stream = (streams[destination] ??= buildStream(destination));
        stream.write(safe);
      },
    }
  );
}

/**
 * Root Pino logger instance. It holds the one log level, which every logger from
 * `createLogger` follows.
 */
export const rootLogger: Logger = buildLogger();
let levelSetByCode = false;

/**
 * Create a child logger with a module binding.
 *
 * @param module - Dotted namespace for the module (e.g. 'orchestrator', 'workflow.executor')
 * @returns Pino child logger with `{ module }` binding
 */
export function createLogger(module: string): Logger {
  const child = rootLogger.child({ module });
  // Pino copies the level onto a child when it creates it: a level value and one method per
  // level. Without the copy the child finds the root's own through its prototype on each
  // call, so a level chosen later also reaches loggers created at import time.
  for (const level of Object.keys(rootLogger.levels.values)) Reflect.deleteProperty(child, level);
  Reflect.deleteProperty(child, pino.symbols.levelValSym);
  return child;
}

/**
 * Set the log level of every logger, including those already created.
 *
 * @param level - One of: 'fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'
 * @throws Error if level is not a valid Pino log level
 */
export function setLogLevel(level: string): void {
  const normalized = level.toLowerCase();
  if (!VALID_LEVELS.has(normalized)) {
    throw new Error(`Invalid log level: '${level}'. Valid levels: ${[...VALID_LEVELS].join(', ')}`);
  }
  rootLogger.level = normalized;
  levelSetByCode = true;
}

/** Test hook: forget that `setLogLevel` ran, so tests do not depend on file order. */
export function resetLogLevelOverride(): void {
  levelSetByCode = false;
}

/**
 * The root logger reads LOG_LEVEL when this module loads, which is before the Archon
 * env files do. The env loader calls this after loading them so a `LOG_LEVEL` in
 * `~/.archon/.env` or `.archon/.env` takes effect. A level a caller already chose with
 * `setLogLevel` (the server launcher passes the CLI's) is not overridden.
 */
export function applyEnvLogLevel(): void {
  if (!levelSetByCode) rootLogger.level = getInitialLevel();
}

export function getLogLevel(): string {
  return rootLogger.level;
}

/**
 * Choose where every logger writes from now on, including loggers already
 * created. The server keeps the default, stdout, which container runtimes
 * collect. The CLI moves logs to stderr so a command's stdout carries only
 * that command's output.
 */
export function setLogDestination(target: LogDestination): void {
  destination = target;
}

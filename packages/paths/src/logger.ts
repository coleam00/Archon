/**
 * Structured logging: one JSON line per event, or a readable form on a terminal
 *
 * Usage:
 *   import { createLogger } from '@archon/paths';
 *   const log = createLogger('orchestrator');
 *   log.info({ conversationId }, 'session_started');
 *   log.error({ err, conversationId }, 'session_failed');
 *
 * Log levels, with the number a JSON line carries:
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
 * Every line is masked by `redactLogLine` before it is formatted or written, so a registered
 * token, a secret env value, a secret of the run that logs or a URL's credentials never reach a
 * log, whatever the calling code logged.
 */

import { hostname } from 'node:os';
import { redactLogLine } from './credential-redaction';
import { serializeLoggedError } from './log-error-serializer';
import { formatLogLine } from './log-terminal-format';

const LEVEL_VALUES = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  // Above every level: nothing is written. The CLI uses it in --json mode to keep stdout to
  // exactly the JSON payload.
  silent: Infinity,
} as const;
export type LogLevel = keyof typeof LEVEL_VALUES;

/** `fields.err` holds an Error. An Error given as the fields is logged as `err`. */
type LogMethod = (...args: [message: string] | [fields: object, message?: string]) => void;

export interface Logger extends Record<Exclude<LogLevel, 'silent'>, LogMethod> {
  /** Follows the parent's level until it is set on this logger. */
  level: LogLevel;
  isLevelEnabled(level: LogLevel): boolean;
  /** A logger that adds `bindings` to each line. */
  child(bindings: Record<string, unknown>): Logger;
  bindings(): Record<string, unknown>;
}

export function isLogLevel(level: string): level is LogLevel {
  return Object.hasOwn(LEVEL_VALUES, level);
}

const LEVEL_NAMES = Object.keys(LEVEL_VALUES).join(', ');

/** The level LOG_LEVEL names; undefined when it is unset, empty or not a level. */
export function envLogLevel(): LogLevel | undefined {
  const level = process.env.LOG_LEVEL?.toLowerCase();
  return level !== undefined && isLogLevel(level) ? level : undefined;
}

function getInitialLevel(): LogLevel {
  const level = envLogLevel();
  if (level !== undefined) return level;
  if (process.env.LOG_LEVEL) {
    // Warn via console since the logger itself isn't configured yet
    console.warn(
      `[logger] Invalid LOG_LEVEL '${process.env.LOG_LEVEL}'. ` +
        `Valid levels: ${LEVEL_NAMES}. Falling back to 'info'.`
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

/** A value as JSON. Logging never fails on a value JSON cannot hold: it writes what it can. */
function toJson(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    // A cycle, a BigInt, or a getter or toJSON that throws.
  }
  const ancestors: unknown[] = [];
  try {
    return JSON.stringify(value, function (this: unknown, _key, member: unknown) {
      if (typeof member === 'bigint') return member.toString();
      if (typeof member !== 'object' || member === null) return member;
      // `this` holds the member, so what was open below it is closed by now.
      ancestors.length = ancestors.indexOf(this) + 1;
      if (ancestors.includes(member)) return '[Circular]';
      ancestors.push(member);
      return member;
    });
  } catch {
    return '"[unable to serialize]"';
  }
}

const PROCESS_FIELDS = { pid: process.pid, hostname: hostname() };

function writeLine(level: number, fields: Record<string, unknown>, message?: string): void {
  // A field cannot replace the level or the time; a message given as one is replaced by the
  // call's own.
  const stamp = { level, time: Date.now() };
  const record: Record<string, unknown> = { ...stamp, ...PROCESS_FIELDS, ...fields, ...stamp };
  if (record.err !== undefined) record.err = serializeLoggedError(record.err);
  const { msg, ...rest } = record;
  rest.msg = message ?? msg;
  const members = Object.entries(rest).flatMap(([key, value]) => {
    const json = toJson(value);
    return json === undefined ? [] : `${JSON.stringify(key)}:${json}`;
  });
  const line = redactLogLine(`{${members.join(',')}}\n`);
  if (logSink) {
    logSink(line, destination);
    return;
  }
  // The process stream keeps log lines in order with `console` output written to the same one.
  const stream = destination === 'stdout' ? process.stdout : process.stderr;
  const readable = stream.isTTY && process.env.NODE_ENV !== 'production';
  stream.write(readable ? formatLogLine(line) : line);
}

function buildLogger(bindings: Record<string, unknown>, parent?: Logger): Logger {
  let ownLevel: LogLevel | undefined;
  const method =
    (level: LogLevel): LogMethod =>
    (first, message?): void => {
      if (!logger.isLevelEnabled(level)) return;
      const value = LEVEL_VALUES[level];
      if (typeof first === 'string') writeLine(value, bindings, first);
      else if (first instanceof Error)
        writeLine(value, { ...bindings, err: first }, message ?? first.message);
      else writeLine(value, { ...bindings, ...first }, message);
    };
  const logger: Logger = {
    trace: method('trace'),
    debug: method('debug'),
    info: method('info'),
    warn: method('warn'),
    error: method('error'),
    fatal: method('fatal'),
    get level() {
      return ownLevel ?? parent?.level ?? 'info';
    },
    set level(level) {
      ownLevel = level;
    },
    isLevelEnabled: level => LEVEL_VALUES[level] >= LEVEL_VALUES[logger.level],
    child: extra => buildLogger({ ...bindings, ...extra }, logger),
    bindings: () => bindings,
  };
  return logger;
}

/** The logger every other one comes from. Its level is theirs until they set their own. */
export const rootLogger: Logger = buildLogger({});
rootLogger.level = getInitialLevel();
let levelSetByCode = false;

/**
 * Create a child logger with a module binding.
 *
 * @param module - Dotted namespace for the module (e.g. 'orchestrator', 'workflow.executor')
 */
export function createLogger(module: string): Logger {
  return rootLogger.child({ module });
}

/**
 * Set the log level of every logger, including those already created.
 *
 * @param level - One of: 'fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'
 * @throws Error if level is not a valid log level
 */
export function setLogLevel(level: string): void {
  const normalized = level.toLowerCase();
  if (!isLogLevel(normalized)) {
    throw new Error(`Invalid log level: '${level}'. Valid levels: ${LEVEL_NAMES}`);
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

export function getLogLevel(): LogLevel {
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

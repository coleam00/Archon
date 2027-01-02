/**
 * What an invocation writes beside its answer. A command that answers and ends writes no log
 * records, because a record before the answer reads as a crash: what it would only have logged
 * prints as one line (`tellOperator`). A process whose log is the only trace of what it does
 * keeps its records instead.
 */
import { setLogDestination, setLogLevel } from '@archon/paths';
import type { LogLevel } from '@archon/paths/logger';
import { setOperatorOutput } from '@archon/paths/operator-warning';

/** What decides an invocation's log level. */
export interface Invocation {
  /** The command mode, as `modeOf` names it. */
  path: string | undefined;
  values: Readonly<Record<string, unknown>>;
  /** The level the operator set in LOG_LEVEL. */
  explicit: LogLevel | undefined;
  /** Its output goes to a log Archon opened for it (`writesBackgroundLog`), or it executes a run. */
  unattended: boolean;
}

/** Whether the process keeps its records: it runs on until it is stopped, or is unattended. */
function keepsRecords({ path, values, unattended }: Invocation): boolean {
  const serves = path === 'serve' && values['download-only'] !== true;
  return unattended || serves || values.watch === true;
}

/** The level an invocation logs at. `--verbose` and LOG_LEVEL show any command's records. */
export function commandLogLevel(invocation: Invocation): LogLevel {
  const { path, values, explicit } = invocation;
  const keeps = keepsRecords(invocation);
  if (values.json || path === 'workflow logs') return 'silent';
  if (values.quiet) {
    if (explicit !== undefined)
      return ['trace', 'debug', 'info'].includes(explicit) ? 'warn' : explicit;
    return keeps ? 'warn' : 'silent';
  }
  if (values.verbose) return 'debug';
  if (explicit !== undefined) return explicit;
  if (!keeps) return 'silent';
  return path === 'serve' ? 'info' : 'warn';
}

let applied: Invocation | undefined;

/** Applies the policy. `--json` prints no line either, and a process that keeps records has it there. */
export function applyOutputPolicy(invocation: Invocation): void {
  applied = invocation;
  // The server's logs are its output, as when it runs directly.
  if (invocation.path === 'serve') setLogDestination('stdout');
  setLogLevel(commandLogLevel(invocation));
  setOperatorOutput(
    invocation.values.json || keepsRecords(invocation)
      ? undefined
      : text => {
          console.error(`Warning: ${text}`);
        }
  );
}

/**
 * This process begins to execute a run, as `workflow signal` and a one-shot `workflow wake` do
 * once the engine admits the continuation. The executor leaves its failures in the log, so the
 * records start here.
 */
export function keepRecordsOfRun(): void {
  if (applied !== undefined) applyOutputPolicy({ ...applied, unattended: true });
}

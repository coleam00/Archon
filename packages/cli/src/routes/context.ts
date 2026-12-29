import { stat } from 'fs/promises';
import { createLogger } from '@archon/paths';
import { writeJsonLine } from '../utils/stdout';
import type { CliCaller } from '../utils/cli-caller';

/** One parsed CLI invocation, as every route function receives it. */
export interface CliRouteContext {
  values: Record<string, unknown>;
  positionals: string[];
  command: string | undefined;
  subcommand: string | undefined;
  /** `--cwd` resolved, or the process working directory. */
  cwd: string;
  /** The directory the project gate resolved; equals `cwd` for commands the gate skips. */
  effectiveCwd: string;
  json: boolean | undefined;
  /** The environment the CLI inherited, before Archon env files loaded. */
  inheritedEnv: NodeJS.ProcessEnv;
  /** The environment forge commands trust (loadCliEnv's result). */
  forgeTrustedEnv: NodeJS.ProcessEnv;
  /** Who the invocation acts as: the operator, or a chat member by its turn credential. */
  caller: CliCaller;
}

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
export function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('cli');
  return cachedLog;
}

/**
 * Emit a failure message and return exit code 1. Under `--json` stdout must
 * stay exactly one machine-readable payload, so the diagnostic goes into an
 * `{ ok: false }` envelope there instead of bare stderr text (or stdout usage).
 */
export async function fail(json: boolean | undefined, message: string): Promise<1> {
  if (json) {
    await writeJsonLine({ ok: false, error: message });
  } else {
    console.error(message);
  }
  return 1;
}

/** A command declared in `COMMAND_FLAGS` or by an operation, which no route serves: a bug here. */
export function unservedCommand({ positionals }: Pick<CliRouteContext, 'positionals'>): never {
  throw new Error(`No route serves 'archon ${positionals.join(' ')}'.`);
}

/** True when `path` exists and is a directory (`validate workflows --workflow-source`). */
export async function isPathDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Print help somebody asked for (`--help`, `archon help`): `printUsageFor`'s text and, for a
 * command that runs operator operations, what the operator table says of each. The table loads
 * every operation's implementation, so nothing else that prints help loads it.
 */
export async function printHelpFor(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>> = {}
): Promise<void> {
  const { helpOperations, renderHelpFor } = await import('../help');
  const facts =
    helpOperations(positionals, values).length === 0
      ? undefined
      : (await import('../help-table/operation-facts')).operationFacts;
  console.log(renderHelpFor(positionals, values, facts));
}

/**
 * Print the usage of `<command> [subcommand...]` positionals and the flags given with them, which
 * select the mode whose flags it shows; none prints the global index. For a bare `archon` and
 * beside a usage error.
 */
export async function printUsageFor(
  positionals: readonly string[] = [],
  values: Readonly<Record<string, unknown>> = {}
): Promise<void> {
  const { renderHelpFor } = await import('../help');
  console.log(renderHelpFor(positionals, values));
}

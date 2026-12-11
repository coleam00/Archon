/**
 * The operator operations as CLI commands. Each command parses its input flags, or the
 * operation's JSON input from `--data-file <path|->`, into the operation's input schema, calls
 * the operation every surface calls, and prints its result or its typed refusal. This module
 * owns only the transport: flags, the JSON envelope, and the exit code of a refusal. How a
 * result reads as text is optional per operation; without it, text mode prints the result.
 */
import { attentionQueueSource } from '@archon/core/operations/attention-queue';
import {
  depsOf,
  parseOperationInput,
  runOperation,
  type AnyOperation,
  type DepsOf,
  type OperationTable,
  type Refusal,
  type RefusalOf,
  type ResultOf,
  type TableDeps,
} from '@archon/core/operations/operation';
import {
  operatorOperations,
  type OperatorOperationName,
  type OperatorOperations,
} from '@archon/core/operations/operator-operations';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { StartedExecutor } from '@archon/core/workflows/start-executor';
import type { IWorkflowStore } from '@archon/workflows/store';
import { cliActor } from '../utils/calling-node';
import { readDataFile } from '../utils/data-file';
import { writeJsonLine } from '../utils/stdout';
import { ATTENTION_OPERATION_TEXT } from './attention-operation-text';
import { HOLD_OPERATION_TEXT } from './hold-operation-text';

/**
 * The exit code of every refusal, apart from success (0) and a usage or other failure (1).
 * The JSON `refusal.code` says which refusal; scripts branch on it, never on the message.
 */
const OPERATION_REFUSAL_EXIT = 2;

/** The parsed flags of one invocation, as the CLI's `parseArgs` gives them. */
export type OperationFlags = Record<string, unknown>;

/** What an operation's text reads beside its result: the store, to say how to act next. */
export type OperationTextStore = Pick<IWorkflowStore, 'getWorkflowRun'>;

/** How one operation reads as CLI text, without `--json`. */
export interface OperationText<Op extends AnyOperation> {
  text(result: ResultOf<Op>, store: OperationTextStore): Promise<string>;
  /** A refusal's text, when it says more than `Error: <message>`. */
  refusal?(refusal: RefusalOf<Op>): string;
}

/** The text of whichever operations of `T` have one. */
export type OperationTexts<T extends OperationTable> = { [N in keyof T]?: OperationText<T[N]> };

/**
 * What the CLI does after an operation of `T` did what was asked, before it prints the
 * result, such as starting what a hold write opened. Each returns lines for stderr, the
 * advice for what it could not do; it never changes the exit code, since the operation stands.
 */
export type OperationAfters<T extends OperationTable> = {
  [N in keyof T]?: (result: ResultOf<T[N]>) => Promise<readonly string[]>;
};

/** What an operation command reads and writes through: the table's deps, and the store its text reads. */
export type OperationCommandDeps<T extends OperationTable> = TableDeps<T> & {
  store: OperationTextStore;
};

const OPERATOR_TEXT: OperationTexts<OperatorOperations> = {
  ...ATTENTION_OPERATION_TEXT,
  ...HOLD_OPERATION_TEXT,
};

const string = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

class UsageError extends Error {}

/**
 * The operation's input: its input flags, each filling the key it is named for, or
 * `--data-file`, never both. No flag is the empty input. The operation's input schema
 * validates it, not this.
 */
async function readInput(input: readonly string[], flags: OperationFlags): Promise<unknown> {
  const given = input.filter(key => flags[key] !== undefined);
  const fromFlags = Object.fromEntries(given.map(key => [key, flags[key]]));
  const dataFile = string(flags['data-file']);
  if (dataFile === undefined) return fromFlags;
  if (given.length > 0)
    throw new UsageError('Pass the input as flags or with --data-file, not both.');
  const source = await readDataFile(dataFile);
  try {
    return JSON.parse(source) as unknown;
  } catch (error) {
    throw new UsageError(`--data-file is not JSON: ${(error as Error).message}`);
  }
}

/** Print a refusal and return its exit code. As text, `usage` follows it when given. */
async function printRefusal<R extends Refusal>(
  refusal: R,
  json: boolean | undefined,
  text: ((refusal: R) => string) | undefined,
  usage?: string
): Promise<number> {
  if (json) await writeJsonLine({ ok: false, refusal });
  else
    console.error(
      [text?.(refusal) ?? `Error: ${refusal.message}`, usage].filter(Boolean).join('\n')
    );
  return OPERATION_REFUSAL_EXIT;
}

/** Print what an operation did: the JSON envelope, its text, or the result itself. */
async function printResult<Op extends AnyOperation>(
  result: ResultOf<Op>,
  json: boolean | undefined,
  text: OperationText<Op> | undefined,
  store: OperationTextStore
): Promise<void> {
  if (json) return writeJsonLine({ ok: true, ...result });
  console.log(
    text === undefined ? JSON.stringify(result, null, 2) : await text.text(result, store)
  );
}

async function execute<Op extends AnyOperation>(
  operation: Op,
  text: OperationText<Op> | undefined,
  after: ((result: ResultOf<Op>) => Promise<readonly string[]>) | undefined,
  deps: DepsOf<Op>,
  store: OperationTextStore,
  flags: OperationFlags,
  json: boolean | undefined,
  env: NodeJS.ProcessEnv
): Promise<number> {
  let raw: unknown;
  try {
    raw = await readInput(Object.keys(operation.cli.input), flags);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    if (json) await writeJsonLine({ ok: false, error: error.message });
    else console.error(error.message);
    return 1;
  }
  // The input is checked before the caller is resolved: a malformed input is `input_invalid`
  // even where the caller cannot be. As text, the usage follows it.
  const parsed = parseOperationInput<Op['input']>(operation, raw);
  if (!parsed.ok) return printRefusal(parsed.refusal, json, text?.refusal, operation.cli.usage);
  const actor = cliActor(string(flags.as), env);
  const outcome = await runOperation(operation, deps, parsed.input, actor, 'cli');
  if (!outcome.ok) return printRefusal(outcome.refusal, json, text?.refusal);
  for (const line of (await after?.(outcome.result)) ?? []) process.stderr.write(`${line}\n`);
  await printResult(outcome.result, json, text, store);
  return 0;
}

/**
 * Run operation `name` of `table` from the CLI: 0 when it did what was asked, 2 for a typed
 * refusal, 1 for a usage error. A failure throws to the CLI's error handler.
 */
export async function runOperationCommand<T extends OperationTable, N extends keyof T & string>(
  table: T,
  deps: OperationCommandDeps<T>,
  name: N,
  flags: OperationFlags,
  json: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
  texts: OperationTexts<T> = {},
  afters: OperationAfters<T> = {}
): Promise<number> {
  const operation = table[name];
  return execute(
    operation,
    texts[name],
    afters[name],
    depsOf(table, deps, name),
    deps.store,
    flags,
    json,
    env
  );
}

/**
 * Start what a lift or allow opened, as a run end or `trigger drain` would: drain every host
 * this install's trigger files name (`drainInstallHosts`). A host only the store names is
 * another machine's, and the text names it. Each failed drain is advice, never a failed lift.
 */
async function startOpened(
  host: WorkflowHost,
  result: { waitingHosts: readonly string[] },
  dispatch: StartDispatch | undefined
): Promise<readonly string[]> {
  if (result.waitingHosts.length === 0) return [];
  const { drainInstallHosts, drainFailureAdvice } = await import('../utils/install-hosts');
  const { spawnAdmitted } = await import('../utils/spawn-admitted');
  const drained = await drainInstallHosts(host, {
    dispatch: dispatch ?? ((requestId, hostId) => spawnAdmitted(host, requestId, hostId)),
  });
  return drained.failures.map(drainFailureAdvice);
}

/** How an admitted start is handed to its executor: a spawned `archon` process, unless a test says otherwise. */
type StartDispatch = (requestId: string, hostId: string) => Promise<StartedExecutor | null>;

/** Operator operation `name` from the CLI, over the CLI's workflow host. */
export async function operatorOperationCommand(
  host: WorkflowHost,
  name: OperatorOperationName,
  flags: OperationFlags,
  json: boolean | undefined,
  dispatch?: StartDispatch
): Promise<number> {
  const deps = {
    queue: attentionQueueSource(host.deps.store, host.records.isolation),
    operations: host.operations,
    store: host.deps.store,
    codebases: host.records.codebases,
    users: host.records.users,
  };
  return runOperationCommand(
    operatorOperations,
    deps,
    name,
    flags,
    json,
    process.env,
    OPERATOR_TEXT,
    {
      'hold-lift': result => startOpened(host, result, dispatch),
      'hold-allow': result => startOpened(host, result, dispatch),
    }
  );
}

/**
 * The operator operations as CLI commands. Each command parses its input flags, or the
 * operation's JSON input from `--data-file <path|->`, into the operation's input schema, calls
 * the operation every surface calls, and prints its result or its typed refusal. This module
 * owns only the transport: flags, the JSON envelope, and the exit code of a refusal, and
 * the host's own part (`OperationHost`): an input default from where it runs, and its work
 * after a write. How a result reads as text is optional per operation; without it, text mode
 * prints the result.
 */
import { loadStoreSelection } from '@archon/core/config/store-selection';
import { createLogger } from '@archon/paths';
import {
  attentionProjectForCwd,
  operatorAttentionQueue,
} from '@archon/core/operations/attention-queue';
import { deleteProject } from '@archon/core/operations/project-delete';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import type { QueuedStartDrain } from '@archon/core/operations/queued-start-drain';
import type { RunOperationDeps } from '@archon/core/operations/run-operations';
import { homeBackupInstall, type HomeBackupDeps } from '@archon/core/operations/home-backup';
import {
  depsOf,
  parseOperationInput,
  runOperation,
  type AnyOperation,
  type CliFlagKind,
  type CliInputFlag,
  type DepsOf,
  type InputOf,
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
import { triggerRetryDeps } from '@archon/core/operations/trigger-operations';
import { runRestartDeps } from '@archon/core/operations/run-restart-operation';
import { defaultTriggerHost } from '@archon/core/workflows/trigger-host';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { cliActor } from '../utils/calling-node';
import { readDataFile } from '../utils/data-file';
import { drainFailureReasons } from '../utils/install-hosts';
import { startWrittenStarts } from '../utils/workflow-host';
import { writeJsonLine } from '../utils/stdout';
import { inputFlag } from '../args';
import { OPERATION_REFUSAL_EXIT } from '../utils/workflow-exit-code';
import { ATTENTION_OPERATION_TEXT } from './attention-operation-text';
import { EVENT_WAIT_OPERATION_TEXT } from './event-wait-text';
import { TRIGGER_OPERATION_TEXT } from './trigger-operation-text';
import { RUN_OPERATION_TEXT } from './run-operation-text';
import { CAPACITY_OPERATION_TEXT } from './capacity-operation-text';
import { HOLD_OPERATION_TEXT } from './hold-operation-text';
import { ISOLATION_OPERATION_TEXT } from './isolation-operation-text';
import { ITEM_CONFIG_OPERATION_TEXT } from './item-config-operation-text';
import { getArchonVersion } from './version';

/** The parsed flags of one invocation, as the CLI's `parseArgs` gives them. */
export type OperationFlags = Record<string, unknown>;

/** What an operation's text reads beside its result: the store, to say how to act next. */
export type OperationTextStore = Pick<IWorkflowStore, 'getWorkflowRun'>;

/** How one operation reads as CLI text, without `--json`. */
export interface OperationText<Op extends AnyOperation> {
  text(result: ResultOf<Op>, store: OperationTextStore): Promise<string>;
  /** A refusal's text, when it says more than `Error: <message>`. */
  refusal?(refusal: RefusalOf<Op>): string;
  /** The exit code of a result, when one is not 0, such as a wait whose deadline came first. */
  exitCode?(result: ResultOf<Op>): number;
}

/** The text of whichever operations of `T` have one. */
export type OperationTexts<T extends OperationTable> = { [N in keyof T]?: OperationText<T[N]> };

/**
 * What this host does after an operation's write succeeded: the work the write lets start,
 * such as continuing a run, which belongs to the host and not to core. It never changes the
 * operation's outcome. `fields` join the JSON result and `text` follows the result's text.
 */
export type OperationHostStep<Op extends AnyOperation> = (
  result: ResultOf<Op>
) => Promise<{ fields: Record<string, unknown>; text: string }>;

/**
 * This host's part in one operation: `input` fills a default the host knows and core does
 * not, such as the working directory's project, into the parsed input; `after` is its work
 * after the write.
 */
export interface OperationHost<Op extends AnyOperation> {
  input?(input: InputOf<Op>): Promise<InputOf<Op>>;
  after?: OperationHostStep<Op>;
}

/** The host's part in whichever operations of `T` have one. */
export type OperationHosts<T extends OperationTable> = {
  [N in keyof T]?: OperationHost<T[N]>;
};

/** What an operation command reads and writes through: the table's deps, and the store its text reads. */
export type OperationCommandDeps<T extends OperationTable> = TableDeps<T> & {
  store: OperationTextStore;
};

export const OPERATOR_TEXT: OperationTexts<OperatorOperations> = {
  ...ATTENTION_OPERATION_TEXT,
  ...EVENT_WAIT_OPERATION_TEXT,
  ...TRIGGER_OPERATION_TEXT,
  ...RUN_OPERATION_TEXT,
  ...CAPACITY_OPERATION_TEXT,
  ...HOLD_OPERATION_TEXT,
  ...ISOLATION_OPERATION_TEXT,
  ...ITEM_CONFIG_OPERATION_TEXT,
};

const string = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

class UsageError extends Error {}

/**
 * A `pairs` flag's values as the map it fills: each `key=value` split at its first `=`. A
 * value without `=`, or a key given twice, is a usage error; whether a key or value is valid
 * is the operation's input schema's to say.
 */
function pairsOf(flag: string, values: unknown): Record<string, string> {
  // A Map, so a `__proto__` key stays a key for the input schema to refuse.
  const pairs = new Map<string, string>();
  for (const value of Array.isArray(values) ? values : [values]) {
    const pair = String(value);
    const at = pair.indexOf('=');
    if (at === -1) throw new UsageError(`--${flag} takes key=value, not '${pair}'.`);
    const key = pair.slice(0, at);
    if (pairs.has(key)) throw new UsageError(`--${flag} names '${key}' twice.`);
    pairs.set(key, pair.slice(at + 1));
  }
  return Object.fromEntries(pairs);
}

/**
 * A flag's value as its input key takes it: an integer flag's text as a number when it reads
 * as one. Text that does not stays text, so the operation's schema refuses it as it would
 * any other input.
 */
function flagValue(kind: CliFlagKind | undefined, value: unknown): unknown {
  if (kind !== 'integer' || typeof value !== 'string' || value.trim() === '') return value;
  const number = Number(value);
  return Number.isFinite(number) ? number : value;
}

/**
 * The operation's input: its input flags, each filling the key it is named for, or
 * `--data-file`, never both. Undefined when neither is given. The operation's input schema
 * validates it, not this: an integer flag that is not a number is passed on as given, for the
 * schema to refuse.
 */
async function readInput(
  input: Readonly<Record<string, CliInputFlag | undefined>>,
  flags: OperationFlags
): Promise<unknown> {
  // A key's flag is spelled in kebab case (`includeClosed` is `--include-closed`).
  const given = Object.keys(input).filter(key => flags[inputFlag(key)] !== undefined);
  const fromFlags =
    given.length === 0
      ? undefined
      : Object.fromEntries(
          given.map(key => [
            key,
            input[key]?.kind === 'pairs'
              ? pairsOf(inputFlag(key), flags[inputFlag(key)])
              : flagValue(input[key]?.kind, flags[inputFlag(key)]),
          ])
        );
  const dataFile = string(flags['data-file']);
  if (dataFile === undefined) return fromFlags;
  if (fromFlags !== undefined)
    throw new UsageError('Pass the input as flags or with --data-file, not both.');
  const source = await readDataFile(dataFile);
  try {
    return JSON.parse(source) as unknown;
  } catch (error) {
    throw new UsageError(`--data-file is not JSON: ${(error as Error).message}`);
  }
}

/** Print a refusal and return its exit code. */
async function printRefusal<R extends Refusal>(
  refusal: R,
  json: boolean | undefined,
  text: ((refusal: R) => string) | undefined
): Promise<number> {
  if (json) await writeJsonLine({ ok: false, refusal });
  else console.error(text?.(refusal) ?? `Error: ${refusal.message}`);
  return OPERATION_REFUSAL_EXIT;
}

async function execute<Op extends AnyOperation>(
  operation: Op,
  text: OperationText<Op> | undefined,
  host: OperationHost<Op> | undefined,
  deps: DepsOf<Op>,
  store: OperationTextStore,
  flags: OperationFlags,
  json: boolean | undefined,
  env: NodeJS.ProcessEnv
): Promise<number> {
  let raw: unknown;
  try {
    raw = await readInput(operation.cli.input, flags);
    // No input is an empty one for an operation whose every input is optional, and a usage
    // error for any other.
    if (raw === undefined) {
      if (!operation.input.safeParse({}).success) throw new UsageError(operation.cli.usage);
      raw = {};
    }
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    if (json) await writeJsonLine({ ok: false, error: error.message });
    else console.error(error.message);
    return 1;
  }
  // The input is checked before the caller is resolved: a malformed input is `input_invalid`
  // even where the caller cannot be.
  const parsed = parseOperationInput<Op['input']>(operation, raw);
  if (!parsed.ok) return printRefusal(parsed.refusal, json, text?.refusal);
  const actor = cliActor(string(flags.as), env);
  const input = (await host?.input?.(parsed.input)) ?? parsed.input;
  const outcome = await runOperation(operation, deps, input, actor, 'cli');
  if (!outcome.ok) return printRefusal(outcome.refusal, json, text?.refusal);
  await printResult(outcome.result, await host?.after?.(outcome.result), json, text, store);
  return text?.exitCode?.(outcome.result) ?? 0;
}

/** Print an operation's result, and after it what the host step did, if it ran. */
async function printResult<Op extends AnyOperation>(
  result: ResultOf<Op>,
  after: Awaited<ReturnType<OperationHostStep<Op>>> | undefined,
  json: boolean | undefined,
  text: OperationText<Op> | undefined,
  store: OperationTextStore
): Promise<void> {
  if (json) {
    await writeJsonLine({ ok: true, ...result, ...after?.fields });
    return;
  }
  console.log(
    text === undefined ? JSON.stringify(result, null, 2) : await text.text(result, store)
  );
  if (after !== undefined) console.log(after.text);
}

/**
 * Run operation `name` of `table` from the CLI: 0 when it did what was asked (or the code its
 * text gives the result), 2 for a typed refusal, 1 for a usage error. A failure throws to the CLI's error handler.
 */
export async function runOperationCommand<T extends OperationTable, N extends keyof T & string>(
  table: T,
  deps: OperationCommandDeps<T>,
  name: N,
  flags: OperationFlags,
  json: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
  texts: OperationTexts<T> = {},
  hosts: OperationHosts<T> = {}
): Promise<number> {
  const operation = table[name];
  return execute(
    operation,
    texts[name],
    hosts[name],
    depsOf(table, deps, name),
    deps.store,
    flags,
    json,
    env
  );
}

/**
 * The CLI host's part in the operator operations. A signal recorded on a wait is continued
 * here at once, as a wake pass would, so a CLI-only install needs no waker for it. The
 * attention feed, given no `--project` or `--all`, reads the working directory's project,
 * as the attention list does; core takes its scope only from its input.
 */
function cliHosts(host: WorkflowHost, cwd: string): OperationHosts<OperatorOperations> {
  return {
    'wait-signal': {
      after: async result => {
        const { continueSignaledWait } = await import('./workflow-continuations');
        const { continuation, text } = await continueSignaledWait(host, result.ref, result.runId);
        return { fields: { continuation }, text };
      },
    },
    attentionFeed: {
      input: async input => {
        if (input.project !== undefined || input.all === true) return input;
        const project = await attentionProjectForCwd(host.records.codebases, cwd);
        return { ...input, project: project.codebaseId ?? project.key };
      },
    },
  };
}

/**
 * Project removal reads and writes the SQL tables directly: on a file store it would find no
 * registration and still delete the managed clone, so that store refuses it before anything.
 */
async function refuseOnFileStore(): Promise<never> {
  throw new FileStoreUnsupportedError('project removal');
}

/**
 * Drain every host this install's trigger files name, after a hold lift or allow or a
 * capacity change opened room, each failure as the operator reads it. Preparing a binding
 * start reads the trusted forge env, so the drain builds its own executing host.
 */
async function drainInstallStarts(forgeTrustedEnv: NodeJS.ProcessEnv): Promise<QueuedStartDrain> {
  const [{ createCliWorkflowHost }, { spawnAdmitted }, { drainInstallHosts, queuedStartDrainOf }] =
    await Promise.all([
      import('../utils/workflow-host'),
      import('../utils/spawn-admitted'),
      import('../utils/install-hosts'),
    ]);
  const host = await createCliWorkflowHost({ forgeTrustedEnv });
  return queuedStartDrainOf(
    await drainInstallHosts(host, {
      dispatch: (requestId, hostId) => spawnAdmitted(host, requestId, hostId),
    })
  );
}

/**
 * The install the backup operations read, as the CLI sees it: `archon update` takes its
 * pre-upgrade backup through the same deps.
 */
export async function cliInstallDeps(): Promise<HomeBackupDeps> {
  // The CLI acts as the operator (`cliActor`), whose permission reads no role.
  return { install: homeBackupInstall(await getArchonVersion(), async () => undefined) };
}

/**
 * Start what an operation wrote here, before the operation reads it back, as a settlement's
 * starts are after the close. Their receipts are durable either way: a preparation that refused
 * or failed is recorded on its binding, which the operation reports, so the failure is logged
 * with the receipts rather than thrown over that report.
 */
function startedHere(
  host: WorkflowHost,
  operation: 'trigger_retry' | 'run_restart'
): (written: readonly SourceReceiptAcceptance[]) => Promise<void> {
  return async written => {
    const failures = await startWrittenStarts(host, written);
    if (failures.length > 0)
      createLogger(`cli.${operation}`).warn(
        {
          receiptIds: written.map(({ receipt }) => receipt.id),
          reasons: drainFailureReasons(failures),
        },
        `${operation}.start_failed`
      );
  };
}

/**
 * Operator operation `name` from the CLI, over the CLI's workflow host. `cwd` is the directory
 * the command runs in, the process's own unless `--cwd` names another; a resumed run continues
 * in a detached owner process started there.
 */
export async function operatorOperationCommand(
  host: WorkflowHost,
  name: OperatorOperationName,
  flags: OperationFlags,
  json: boolean | undefined,
  forgeTrustedEnv: NodeJS.ProcessEnv,
  cwd: string = process.cwd()
): Promise<number> {
  const deps = {
    queue: operatorAttentionQueue(host.deps.store, host.records.isolation),
    operations: host.operations,
    projects: {
      codebases: host.records.codebases,
      users: host.records.users,
      deleteProject: (await loadStoreSelection()) === 'files' ? refuseOnFileStore : deleteProject,
    },
    runTargets: { store: host.deps.store, codebases: host.records.codebases },
    // Loaded only when a resume continues a run, so other operations do not load the launch.
    continueRun: async (...args: Parameters<RunOperationDeps['continueRun']>) =>
      (await import('./workflow-detach')).cliContinueRun(cwd)(...args),
    drainQueuedStarts: () => drainInstallStarts(forgeTrustedEnv),
    capacity: {
      store: host.deps.store,
      roleOf: async (userId: string) => (await host.records.users.getUserById(userId))?.role,
    },
    holds: {
      store: host.deps.store,
      codebases: host.records.codebases,
      roleOf: async (userId: string) => (await host.records.users.getUserById(userId))?.role,
    },
    itemConfig: {
      store: host.deps.store,
      roleOf: async (userId: string) => (await host.records.users.getUserById(userId))?.role,
    },
    ...(await cliInstallDeps()),
    store: host.deps.store,
    // A retry's starts are prepared here, before the operation reads them back.
    ...triggerRetryDeps(host, startedHere(host, 'trigger_retry')),
    // A restart is recorded for the host this install's starts default to, and prepared here,
    // its run detached, before the operation reads it back, as a retry's starts are.
    ...runRestartDeps(host, {
      hostId: defaultTriggerHost().hostId,
      started: startedHere(host, 'run_restart'),
    }),
  };
  return runOperationCommand(
    operatorOperations,
    deps,
    name,
    flags,
    json,
    process.env,
    OPERATOR_TEXT,
    cliHosts(host, cwd)
  );
}

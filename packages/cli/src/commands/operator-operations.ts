/**
 * The operator operations as CLI commands. Each command parses its input flags, or the
 * operation's JSON input from `--data-file <path|->`, into the operation's input schema, calls
 * the operation every surface calls, and prints its result or its typed refusal. This module
 * owns only the transport: flags (a relative path flag resolved against the working directory),
 * the JSON envelope, the exit code of a refusal, and the host's own part (`OperationHost`): an
 * input default from where it runs. Text is optional per operation; without it, text mode prints the result.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { bundledSourcePlugins } from '@archon/adapters/sources/bundled';
import { loadStoreSelection } from '@archon/core/config/store-selection';
import { createLogger } from '@archon/paths';
import {
  attentionProjectForCwd,
  operatorAttentionQueue,
} from '@archon/core/operations/attention-queue';
import { deleteProject } from '@archon/core/operations/project-delete';
import * as namedCredentials from '@archon/core/db/named-credentials';
import { moveCodebase, renameCodebase } from '@archon/core/db/codebases';
import * as oauthGrants from '@archon/core/db/oauth-grants';
import * as operatorTokens from '@archon/core/db/operator-tokens';
import { getUserById } from '@archon/core/db/users';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import {
  drainFailureReasons,
  queuedStartDrainOf,
  type QueuedStartDrain,
} from '@archon/core/operations/queued-start-drain';
import type { RunOperationDeps } from '@archon/core/operations/run-operations';
import {
  homeBackupInstall,
  type HomeBackupDeps,
} from '@archon/core/operations/home-backup-install';
import {
  depsOf,
  invokeOperation,
  parseOperationInput,
  type AnyOperation,
  type CliInputFlag,
  type InputOf,
  type OperationTable,
  type PermissionDeps,
  type Refusal,
  type RefusalOf,
  type ResultOf,
  type TableDeps,
} from '@archon/core/operations/operation';
import {
  operatorOperations,
  type OperatorDeps,
  type OperatorOperationName,
  type OperatorOperations,
} from '@archon/core/operations/operator-operations';
import { triggerRetryDeps } from '@archon/core/operations/trigger-retry';
import { runRestartDeps } from '@archon/core/operations/run-restart-operation';
import {
  runStartDeps,
  type RunStarted,
  type RunStartRefusal,
} from '@archon/core/operations/run-start-operation';
import { installTriggerHost } from '@archon/core/workflows/trigger-host';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { unrecordedFaults } from '@archon/core/workflows/resource-start-drain-error';
import { withdrawQueuedStart } from '@archon/core/workflows/queued-launch-source';
import type { RunActor } from '@archon/core/operations/run-authorization';
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { cliActor, explainCallingRunUnknown } from '../utils/calling-node';
import { type CliCaller, OPERATOR_CALLER } from '../utils/cli-caller';
import { cliRunAsUser } from '../utils/cli-run-as';
import { readDataFile } from '../utils/data-file';
import { startWrittenStarts } from '../utils/workflow-host';
import { writeJsonLine } from '../utils/stdout';
import { inputFlagName } from '../args';
import { inputFlagSpec, missingFlags, operationUsage } from '../routes/operator-operations';
import { operationExit, refusalExit, type CliExit, type OperationExit } from '../utils/exit-codes';
import {
  ATTENTION_CLAIM_OPERATION_TEXT,
  ATTENTION_OPERATION_TEXT,
} from './attention-operation-text';
import { EVENT_WAIT_OPERATION_TEXT } from './event-wait-text';
import { TRIGGER_OPERATION_TEXT } from './trigger-operation-text';
import type { QueuedStartRead } from './queued-start-text';
import { RUN_OPERATION_TEXT } from './run-operation-text';
import { RUN_CLEANUP_OPERATION_TEXT } from './run-cleanup-operation-text';
import { CAPACITY_OPERATION_TEXT } from './capacity-operation-text';
import { TRACKER_OPERATION_TEXT } from './tracker-operation-text';
import { HOLD_OPERATION_TEXT } from './hold-operation-text';
import { PROJECT_OPERATION_TEXT } from './project-operation-text';
import { CREDENTIAL_OPERATION_TEXT } from './credential-operation-text';
import { ISOLATION_OPERATION_TEXT } from './isolation-operation-text';
import { ITEM_CONFIG_OPERATION_TEXT } from './item-config-operation-text';
import { ITEM_OPERATION_TEXT } from './item-operation-text';
import { EVENT_OPERATION_TEXT } from './event-operation-text';
import { cliItemOrderDeps } from './item-order-deps';
import { ITEM_RECORD_OPERATION_TEXT } from './item-record-operation-text';
import { ITEM_END_OPERATION_TEXT } from './item-end-operation-text';
import { LINK_OPERATION_TEXT } from './link-operation-text';
import { NODE_SESSION_OPERATION_TEXT } from './node-session-operation-text';
import { RULING_OPERATION_TEXT } from './ruling-operation-text';
import { LANDING_OPERATION_TEXT } from './landing-operation-text';
import { OPERATOR_TOKEN_OPERATION_TEXT } from './operator-token-operation-text';
import { OAUTH_GRANT_OPERATION_TEXT } from './oauth-grant-operation-text';
import { getArchonVersion } from './version';

/** The parsed flags of one invocation, as the CLI's `parseArgs` gives them. */
export type OperationFlags = Record<string, unknown>;

/** What an operation's text reads beside its result: the store, to name a project and say how to act next. */
export type OperationTextStore = Pick<
  IWorkflowStore,
  'getWorkflowRun' | 'listQueuedStartsOffHosts' | 'getProjectByKey' | QueuedStartRead
>;

/**
 * How operation `N` reads as CLI text, without `--json`. Only one whose name is given may have
 * an `exitCode`, and only of the codes `OPERATION_EXITS` declares for it.
 */
export interface OperationText<Op extends AnyOperation, N = never> {
  text(result: ResultOf<Op>, store: OperationTextStore): Promise<string>;
  /** A refusal's text, when it says more than `Error: <message>`. */
  refusal?(refusal: RefusalOf<Op>): string;
  /** The exit code of a result, when one is not 0, such as a wait whose deadline came first. */
  exitCode?(result: ResultOf<Op>): OperationExit<N>;
}

/** The text of whichever operations of `T` have one. */
export type OperationTexts<T extends OperationTable> = {
  [N in keyof T]?: OperationText<T[N], N>;
};

/**
 * This host's part in one operation: `input` fills a default the host knows and core does
 * not, such as the working directory's project, into the parsed input. `settle` reads the
 * result before it is printed, and may refuse it instead, by the address's switches (a start
 * `--no-queue` withdrew); `follow` goes on after it is printed and gives the exit code, such
 * as a start followed to its run's end.
 */
export interface OperationHost<Op extends AnyOperation, N = never> {
  input?(input: InputOf<Op>): Promise<InputOf<Op>>;
  settle?(
    result: ResultOf<Op>,
    flags: OperationFlags
  ): Promise<{ ok: true; result: ResultOf<Op> } | { ok: false; refusal: RefusalOf<Op> }>;
  follow?(
    result: ResultOf<Op>,
    flags: OperationFlags,
    json: boolean | undefined
  ): Promise<OperationExit<N>>;
}

/** The host's part in whichever operations of `T` have one. */
export type OperationHosts<T extends OperationTable> = {
  [N in keyof T]?: OperationHost<T[N], N>;
};

/** What an operation command reads and writes through: the table's deps, and the store its text reads. */
export type OperationCommandDeps<T extends OperationTable> = TableDeps<T> & {
  store: OperationTextStore;
};

export const OPERATOR_TEXT: OperationTexts<OperatorOperations> = {
  ...ATTENTION_OPERATION_TEXT,
  ...ATTENTION_CLAIM_OPERATION_TEXT,
  ...EVENT_WAIT_OPERATION_TEXT,
  ...TRIGGER_OPERATION_TEXT,
  ...EVENT_OPERATION_TEXT,
  ...RUN_OPERATION_TEXT,
  ...RUN_CLEANUP_OPERATION_TEXT,
  ...NODE_SESSION_OPERATION_TEXT,
  ...CAPACITY_OPERATION_TEXT,
  ...TRACKER_OPERATION_TEXT,
  ...HOLD_OPERATION_TEXT,
  ...PROJECT_OPERATION_TEXT,
  ...CREDENTIAL_OPERATION_TEXT,
  ...ISOLATION_OPERATION_TEXT,
  ...ITEM_CONFIG_OPERATION_TEXT,
  ...ITEM_OPERATION_TEXT,
  ...ITEM_RECORD_OPERATION_TEXT,
  ...ITEM_END_OPERATION_TEXT,
  ...RULING_OPERATION_TEXT,
  ...LANDING_OPERATION_TEXT,
  ...LINK_OPERATION_TEXT,
  ...OPERATOR_TOKEN_OPERATION_TEXT,
  ...OAUTH_GRANT_OPERATION_TEXT,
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
 * A flag's value as its input key takes it: a path flag's relative path resolved against
 * `cwd` (one starting with `~` is left for the operation to expand), and an integer flag's
 * text, an optional sign and decimal digits, as a whole number. Any other text (`0x10`, `1e1`, ` 5`) is a usage error
 * naming the flag and its unit; whether the number is in range is the operation's input
 * schema's to say.
 */
function flagValue(key: string, input: CliInputFlag, value: unknown, cwd: string): unknown {
  if (typeof value !== 'string') return value;
  if (input.kind === 'path') return value.startsWith('~') ? value : resolve(cwd, value);
  if (input.kind !== 'integer') return value;
  const number = Number(value);
  if (!/^[+-]?\d+$/.test(value) || !Number.isSafeInteger(number))
    throw new UsageError(`${inputFlagSpec(key, input)} takes a whole number, not '${value}'.`);
  return number;
}

/** The text of the file at `path`, relative to `cwd`, or a usage error naming `what` reads it. */
async function fileText(path: string, cwd: string, what: string): Promise<string> {
  const file = resolve(cwd, path);
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    throw new UsageError(`${what} cannot read '${file}': ${err.code ?? err.message}`);
  }
}

/** A document flag's file, read as YAML (JSON is YAML too); an empty file is an empty one. */
async function documentValue(flag: string, path: string, cwd: string): Promise<unknown> {
  const text = await fileText(path, cwd, `--${flag}`);
  try {
    return Bun.YAML.parse(text) ?? {};
  } catch (error) {
    throw new UsageError(`--${flag} is not YAML or JSON: ${(error as Error).message}`);
  }
}

/**
 * A pairs flag's map: its `key=value` pairs, and the `key=path` pairs of its `files` flag
 * with each file's exact content as the value. A key given by both is a usage error.
 */
async function pairsValue(
  input: CliInputFlag,
  flag: string,
  values: unknown,
  files: unknown,
  cwd: string
): Promise<Record<string, string>> {
  const pairs = values === undefined ? {} : pairsOf(flag, values);
  if (files === undefined || input.files === undefined) return pairs;
  const filesFlag = input.files.flag;
  const entries = Object.entries(pairs);
  for (const [key, path] of Object.entries(pairsOf(filesFlag, files))) {
    if (Object.hasOwn(pairs, key))
      throw new UsageError(`'${key}' is given by both --${flag} and --${filesFlag}: give it once.`);
    entries.push([key, await fileText(path, cwd, `--${filesFlag} ${key}`)]);
  }
  return Object.fromEntries(entries);
}

/** The value of input `key` from its flags, or undefined when none of them is given. */
async function inputValue(
  key: string,
  input: CliInputFlag,
  flags: OperationFlags,
  cwd: string
): Promise<unknown> {
  const flag = inputFlagName(key, input);
  const value = flags[flag];
  const files = input.files !== undefined ? flags[input.files.flag] : undefined;
  if (value === undefined && files === undefined) return undefined;
  if (input.kind === 'pairs') return pairsValue(input, flag, value, files, cwd);
  if (input.kind === 'document' && typeof value === 'string')
    return documentValue(flag, value, cwd);
  return flagValue(key, input, value, cwd);
}

/**
 * The input a call's flags gave. A flag left out is a usage error naming it, even beside a
 * malformed value. Any other input the schema refuses goes on to the operation, which answers
 * `input_invalid`.
 */
function flagInput(operation: AnyOperation, raw: unknown): unknown {
  const parsed = parseOperationInput(operation, raw);
  const missing = parsed.ok ? undefined : missingFlags(operation.cli, parsed.missing);
  if (missing === undefined) return raw;
  throw new UsageError(`${missing}\n${operationUsage(operation.cli)}`);
}

/**
 * The operation's input: its input flags, each filling the key it is named for, or
 * `--data-file`, never both. This checks the flags' syntax and that none is left out
 * (`flagInput`); the operation's input schema validates every value, and all of the JSON.
 */
async function readInput(
  operation: AnyOperation,
  flags: OperationFlags,
  cwd: string
): Promise<unknown> {
  const given: [string, unknown][] = [];
  for (const [key, flag] of Object.entries(operation.cli.input)) {
    const value = flag === undefined ? undefined : await inputValue(key, flag, flags, cwd);
    if (value !== undefined) given.push([key, value]);
  }
  const dataFile = string(flags['data-file']);
  if (dataFile === undefined) return flagInput(operation, Object.fromEntries(given));
  if (given.length > 0)
    throw new UsageError('Pass the input as flags or with --data-file, not both.');
  const source = await readDataFile(dataFile);
  try {
    return JSON.parse(source) as unknown;
  } catch (error) {
    throw new UsageError(`--data-file is not JSON: ${(error as Error).message}`);
  }
}

/**
 * An `input_invalid` refusal with the input keys named whose flag spelling `raw` holds as a
 * top-level key (`"inside-home"` for `insideHome`). Flags fill their keys by name, so only
 * `--data-file` JSON can hold one; it stays refused, never read as an alias.
 */
function namingMeantKeys<R extends Refusal>(
  refusal: R,
  input: Readonly<Record<string, CliInputFlag | undefined>>,
  raw: unknown
): R {
  if (refusal.code !== 'input_invalid' || typeof raw !== 'object' || raw === null) return refusal;
  const given = Object.keys(raw);
  const meant = Object.entries(input).flatMap(([key, input]) => {
    if (input === undefined) return [];
    const flag = inputFlagName(key, input);
    return flag !== key && given.includes(flag) ? [`"${key}", not "${flag}"`] : [];
  });
  if (meant.length === 0) return refusal;
  const hint = `the JSON keys are the input names, not their flag spellings: ${meant.join(', ')}`;
  return { ...refusal, message: `${refusal.message}; ${hint}` };
}

/** Print a refusal and return its exit code. */
async function printRefusal<R extends Refusal>(
  refusal: R,
  json: boolean | undefined,
  text: ((refusal: R) => string) | undefined
): Promise<CliExit> {
  if (json) await writeJsonLine({ ok: false, refusal });
  else console.error(text?.(refusal) ?? `Error: ${refusal.message}`);
  return refusalExit();
}

/** Print a result, then follow it when the host does, and give the command's exit code. */
async function finish<Op extends AnyOperation, N extends string>(
  name: N,
  result: ResultOf<Op>,
  context: {
    json: boolean | undefined;
    text: OperationText<Op, N> | undefined;
    host: OperationHost<Op, N> | undefined;
    store: OperationTextStore;
    flags: OperationFlags;
  }
): Promise<CliExit> {
  const { json, text, host, store, flags } = context;
  await printResult(result, json, text, store);
  if (host?.follow !== undefined)
    return operationExit(name, await host.follow(result, flags, json));
  return text?.exitCode === undefined ? 0 : operationExit(name, text.exitCode(result));
}

/** Print an operation's result. */
async function printResult<Op extends AnyOperation>(
  result: ResultOf<Op>,
  json: boolean | undefined,
  text: OperationText<Op> | undefined,
  store: OperationTextStore
): Promise<void> {
  if (json) {
    await writeJsonLine({ ok: true, ...result });
    return;
  }
  console.log(
    text === undefined ? JSON.stringify(result, null, 2) : await text.text(result, store)
  );
}

/**
 * Run operation `name` of `table` from the CLI: 0 when it did what was asked (or the code its
 * text gives the result), 2 for a typed refusal, 1 for a usage error. A failure throws to the CLI's error handler.
 * `cwd` is the directory a relative path flag resolves against.
 */
export async function runOperationCommand<T extends OperationTable, N extends keyof T & string>(
  table: T,
  deps: OperationCommandDeps<T>,
  name: N,
  flags: OperationFlags,
  json: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
  texts: OperationTexts<T> = {},
  hosts: OperationHosts<T> = {},
  cwd: string = process.cwd(),
  caller: CliCaller = OPERATOR_CALLER
): Promise<CliExit> {
  const operation = table[name];
  const text: OperationText<T[N], N> | undefined = texts[name];
  const host: OperationHost<T[N], N> | undefined = hosts[name];
  let raw: unknown;
  try {
    raw = await readInput(operation, flags, cwd);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    if (json) await writeJsonLine({ ok: false, error: error.message });
    else console.error(error.message);
    return 1;
  }
  const actor = cliActor(string(flags.as), caller, env);
  const invoked = await invokeOperation(
    operation,
    depsOf(table, deps, name),
    raw,
    actor,
    'cli',
    host?.input
  ).catch((error: unknown) => {
    throw explainCallingRunUnknown(error);
  });
  const outcome =
    invoked.ok && host?.settle !== undefined ? await host.settle(invoked.result, flags) : invoked;
  if (!outcome.ok) {
    const refusal = namingMeantKeys(outcome.refusal, operation.cli.input, raw);
    return printRefusal(refusal, json, text?.refusal);
  }
  return finish(name, outcome.result, { json, text, host, store: deps.store, flags });
}

/**
 * The CLI host's part in the operator operations. The attention feed, given no `--project`
 * or `--all`, reads the working directory's project, as the attention list does; core takes
 * its scope only from its input. The feed's `project` names only a registered project, so an
 * unregistered directory's project cannot be passed to it.
 */
function cliHosts(host: WorkflowHost, cwd: string): OperationHosts<OperatorOperations> {
  return {
    runStart: {
      settle: async (result, flags) =>
        flags['no-queue'] === true && result.status === 'queued'
          ? await refuseQueuedStart(host, result)
          : { ok: true, result },
      // `--json` prints the start alone: a transcript after it would break the one JSON line.
      follow: async (result, flags, json) =>
        json || flags['no-follow'] === true
          ? 0
          : (await import('./workflow-run-follow')).followStartedRun(host, result, cwd),
    },
    attentionFeed: {
      input: async input => {
        if (input.project !== undefined || input.all === true) return input;
        const project = await attentionProjectForCwd(host.records.codebases, cwd);
        if (project.codebaseId === null)
          throw new Error(
            'This directory is not a registered project, so `--wait` has no project to scope to. ' +
              'Pass --all, or register it with `archon project add --path <dir>`; `archon workflow attention` ' +
              'without --wait lists its runs from here.'
          );
        return { ...input, project: project.codebaseId };
      },
    },
  };
}

/**
 * A start `--no-queue` refuses because it queued: its request withdrawn and its captured source
 * released, as `refused`. One admitted before the withdrawal reached it stands as admitted.
 */
async function refuseQueuedStart(
  host: WorkflowHost,
  start: RunStarted
): Promise<{ ok: true; result: RunStarted } | { ok: false; refusal: RunStartRefusal }> {
  const requestId = start.runId ?? '';
  const withdrawn = await withdrawQueuedStart(host.deps.store, requestId);
  if (withdrawn === null || 'status' in withdrawn)
    return { ok: true, result: { ...start, status: 'admitted' } };
  const reason = 'its slot is full, and --no-queue refuses to queue it';
  const left =
    withdrawn.source === 'left' ? `, but its source was not removed: ${withdrawn.problem}` : '.';
  return {
    ok: false,
    refusal: {
      code: 'refused',
      message: `The start of workflow '${start.workflowName}' was refused: ${reason}. Its queued request ${requestId} was withdrawn${left}`,
      receiptId: start.receiptId,
      reason,
    },
  };
}

/**
 * Project rename, move and removal read and write the SQL tables directly: on a file store a
 * removal would find no registration and still delete the managed clone, and a rename or move
 * would find no row, so that store refuses them before anything.
 */
function refuseOnFileStore(capability: string): () => Promise<never> {
  return async () => {
    throw new FileStoreUnsupportedError(capability);
  };
}

/**
 * Drain every host this install covers (`installHosts`), after a hold withdrawal or allow or a
 * capacity change opened room, each failure as the operator reads it. Preparing a binding
 * start reads the trusted forge env, so the drain builds its own executing host.
 */
async function drainInstallStarts(forgeTrustedEnv: NodeJS.ProcessEnv): Promise<QueuedStartDrain> {
  const [{ createCliWorkflowHost }, { spawnAdmitted }, { drainInstallHosts }] = await Promise.all([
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
 * The install the backup operations read, as the CLI sees it, and the user row whose role the
 * table reads for an admin-only operation: `archon update` takes its pre-upgrade backup through
 * the same deps. The table asks `userOf` only of a user, which the CLI acts as only for a chat member's
 * turn credential (`CliCaller`); the operator it lets through without asking.
 */
export async function cliInstallDeps(): Promise<HomeBackupDeps & PermissionDeps> {
  return { install: homeBackupInstall(await getArchonVersion()), userOf: getUserById };
}

/**
 * Start what an operation wrote here, before the operation reads it back, as a settlement's
 * starts are after the close. Their receipts are durable either way: a preparation that refused
 * or that a fault stopped is recorded on its binding, which the operation reports, so the failure
 * is logged with the receipts rather than thrown over that report. It is logged at info: the
 * operation's translated refusal is what the operator reads, and the CLI prints warn and above by
 * default. One whose outcome the store did not take is thrown, since the binding says nothing of it.
 */
function startedHere(
  host: WorkflowHost,
  operation: 'trigger_retry' | 'run_restart' | 'run_start' | 'item_order'
): (written: readonly SourceReceiptAcceptance[]) => Promise<void> {
  return async written => {
    const { failures } = await startWrittenStarts(host, written);
    if (failures.length === 0) return;
    const receiptIds = written.map(({ receipt }) => receipt.id);
    createLogger(`cli.${operation}`).info(
      { receiptIds, reasons: drainFailureReasons(failures) },
      `${operation}.start_failed`
    );
    const unrecorded = unrecordedFaults(failures);
    if (unrecorded.length > 0)
      throw new Error(
        `The start is recorded as receipt ${receiptIds.join(', ')}, but whether it began is not known. Do not start it again. See where it stands: ${receiptIds.map(id => `archon trigger inspect ${id}`).join('; ')}. The cause: ${drainFailureReasons(unrecorded)}`
      );
  };
}

/**
 * The CLI's projects: registration works on either store; rename, move and removal are SQL-only.
 * A clone authenticates with the ambient Git credentials, as the CLI has no GitHub App.
 */
async function cliProjectDeps(host: WorkflowHost): Promise<OperatorDeps['projects']> {
  const files = (await loadStoreSelection()) === 'files';
  return {
    codebases: host.records.codebases,
    renameProject: files ? refuseOnFileStore('project rename') : renameCodebase,
    moveProject: files ? refuseOnFileStore('project move') : moveCodebase,
    deleteProject: files ? refuseOnFileStore('project removal') : deleteProject,
  };
}

/**
 * What the operator operations read from the CLI, over the CLI's workflow host: the deps an
 * operation command and `archon chat`'s operation tools run over. `cwd` is the directory the
 * CLI runs in; a resumed run continues in a detached owner process started there. A chat
 * member exists only where distinct users do (only there is a turn credential minted).
 */
export async function cliOperatorDeps(
  host: WorkflowHost,
  cwd: string,
  forgeTrustedEnv: NodeJS.ProcessEnv,
  caller: CliCaller = OPERATOR_CALLER
): Promise<OperatorDeps> {
  const distinctUsers = () => caller.kind === 'member';
  // Resolved only when a start is written: most operations never read it, and choosing it
  // can open the store.
  const triggerHostId = async () => (await installTriggerHost(host.deps.store)).hostId;
  // A CLI wakes no runs: a server, a wake pass or a resume continues an answered pause.
  const hostWaking = 'wakes_none';
  return {
    queue: operatorAttentionQueue(host.deps.store, host.records.isolation, hostWaking),
    operations: host.operations,
    projects: await cliProjectDeps(host),
    runTargets: { store: host.deps.store, codebases: host.records.codebases },
    events: { bundled: bundledSourcePlugins, codebases: host.records.codebases },
    endTurns: { store: host.deps.store },
    nodeSessions: {
      store: host.deps.store,
      getConversation: id => host.records.conversations.getConversationById(id),
      distinctUsers,
    },
    // Loaded only when a resume continues a run, so other operations do not load the launch.
    continueRun: async (...args: Parameters<RunOperationDeps['continueRun']>) =>
      (await import('./workflow-detach')).cliContinueRun(cwd)(...args),
    // A signalled wait is continued here at once, as a wake pass would, so a CLI-only install
    // needs no waker for it. Loaded only when a signal lands, like `continueRun`.
    continueSignaledWait: async (ref: string, runId: string) =>
      (await import('./workflow-continuations')).continueSignaledWait(host, ref, runId),
    hostWaking,
    // It drains only what a command asks for, so it tries no start again by itself.
    drainsHost: () => false,
    drainQueuedStarts: () => drainInstallStarts(forgeTrustedEnv),
    capacity: { store: host.deps.store },
    runCleanup: { store: host.deps.store },
    triggerRepairs: { store: host.deps.store },
    holds: { store: host.deps.store, codebases: host.records.codebases },
    credentials: { store: namedCredentials, codebases: host.records.codebases },
    itemConfig: { store: host.deps.store },
    items: { store: host.deps.store },
    itemEnds: { store: host.deps.store },
    rulings: { store: host.deps.store },
    itemRecords: { store: host.deps.store },
    landings: { store: host.deps.store },
    links: { store: host.deps.store },
    operatorTokens,
    oauthGrants,
    ...(await cliInstallDeps()),
    // A retry's starts are prepared here, before the operation reads them back.
    ...triggerRetryDeps(host, startedHere(host, 'trigger_retry')),
    // A restart is recorded on the install's trigger host, which every CLI drain covers, and
    // prepared here, its run detached, before the operation reads it back, as a retry's
    // starts are.
    ...runRestartDeps(host, {
      hostId: triggerHostId,
      started: startedHere(host, 'run_restart'),
    }),
    itemOrder: cliItemOrderDeps(host, startedHere(host, 'item_order')),
    // A start is recorded and prepared here as a restart is, and runs as the CLI's user.
    ...runStartDeps(host, {
      hostId: triggerHostId,
      started: startedHere(host, 'run_start'),
      runAs: async () => (await cliRunAsUser(host.records.users)).runAsUserId,
      distinctUsers,
    }),
  };
}

/**
 * Operator operation `name` from its CLI route (`subcommand` is the command's second word), on
 * a workflow host of its own. An operation that continues a run in this process (`workflow
 * signal`) builds a host that executes workflows, and a start this process prepares
 * (`workflow run` and `item order`, whose preparation fetches the project's base with the forge credential) one
 * that prepares only, so a misconfigured GitHub App fails before anything is written.
 */
export async function cliOperatorOperation(
  name: OperatorOperationName,
  flags: OperationFlags,
  json: boolean | undefined,
  context: {
    forgeTrustedEnv: NodeJS.ProcessEnv;
    cwd: string;
    subcommand: string | undefined;
    caller: CliCaller;
  }
): Promise<CliExit> {
  const [{ createCliWorkflowHost }, { isContinueSubcommand }] = await Promise.all([
    import('../utils/workflow-host'),
    import('../dispatch-guards'),
  ]);
  const { forgeTrustedEnv, cwd, subcommand, caller } = context;
  const execution = isContinueSubcommand(subcommand)
    ? { forgeTrustedEnv }
    : name === 'runStart' || name === 'itemOrder'
      ? { forgeTrustedEnv, preparesOnly: true as const }
      : undefined;
  const host = await createCliWorkflowHost(execution);
  return operatorOperationCommand(host, name, flags, json, forgeTrustedEnv, cwd, caller);
}

/**
 * The workflow host `archon chat` follows its runs on, and the operator deps its starts and
 * operation tools run over it. It prepares the starts a message writes, as `workflow run`'s
 * host does, and hands each admitted run to a detached executor.
 */
export async function cliChatOperatorDeps(
  cwd: string,
  forgeTrustedEnv: NodeJS.ProcessEnv
): Promise<{ host: WorkflowHost; operatorDeps: OperatorDeps }> {
  const { createCliWorkflowHost } = await import('../utils/workflow-host');
  const host = await createCliWorkflowHost({ forgeTrustedEnv, preparesOnly: true });
  return { host, operatorDeps: await cliOperatorDeps(host, cwd, forgeTrustedEnv) };
}

/**
 * Operator operation `name` called in process by a CLI path that is not its command, such as a
 * run's `archon forge` call recording the item's change and merge, over a workflow host of its
 * own and through the same deps and checks as the command. `via` is the surface it records.
 */
export async function invokeCliOperation<N extends OperatorOperationName>(
  name: N,
  input: InputOf<OperatorOperations[N]>,
  actor: RunActor,
  via: RecordSurface,
  forgeTrustedEnv: NodeJS.ProcessEnv
): Promise<Awaited<ReturnType<typeof invokeOperation<OperatorOperations[N]>>>> {
  const { createCliWorkflowHost } = await import('../utils/workflow-host');
  const deps = await cliOperatorDeps(await createCliWorkflowHost(), process.cwd(), forgeTrustedEnv);
  return invokeOperation(
    operatorOperations[name],
    depsOf(operatorOperations, deps, name),
    input,
    actor,
    via
  ).catch((error: unknown) => {
    throw explainCallingRunUnknown(error);
  });
}

/**
 * Operator operation `name` from the CLI, over the CLI's workflow host, as `caller`. `cwd` is
 * the directory the command runs in, the process's own unless `--cwd` names another.
 */
export async function operatorOperationCommand(
  host: WorkflowHost,
  name: OperatorOperationName,
  flags: OperationFlags,
  json: boolean | undefined,
  forgeTrustedEnv: NodeJS.ProcessEnv,
  cwd: string = process.cwd(),
  caller: CliCaller = OPERATOR_CALLER
): Promise<CliExit> {
  const operator = await cliOperatorDeps(host, cwd, forgeTrustedEnv, caller);
  return runOperationCommand(
    operatorOperations,
    { ...operator, store: host.deps.store },
    name,
    flags,
    json,
    process.env,
    OPERATOR_TEXT,
    cliHosts(host, cwd),
    cwd,
    caller
  );
}

/**
 * `archon workflow try`: the `runStart` operation, as `workflow run` calls it, on a start that
 * reads its workflow from the local checkout `source` as it is (`launch.discoveryCwd`) rather
 * than from the project's. The drain refuses a workflow that does not come from it. Not an
 * operation of its own: only the CLI starts from a directory on this machine.
 */
export async function workflowTryCommand(
  flags: OperationFlags,
  json: boolean | undefined,
  context: { forgeTrustedEnv: NodeJS.ProcessEnv; cwd: string; source: string }
): Promise<CliExit> {
  const { createCliWorkflowHost } = await import('../utils/workflow-host');
  const { forgeTrustedEnv, cwd, source } = context;
  // As `workflow run`: the start's preparation fetches with the forge credential.
  const host = await createCliWorkflowHost({ forgeTrustedEnv, preparesOnly: true });
  // `workflow try` is not on the table, so a chat member never reaches it.
  const operator = await cliOperatorDeps(host, cwd, forgeTrustedEnv);
  const deps = {
    ...operator,
    runStart: { ...operator.runStart, discoveryCwd: resolve(cwd, source) },
    store: host.deps.store,
  };
  return runOperationCommand(
    operatorOperations,
    deps,
    'runStart',
    flags,
    json,
    process.env,
    OPERATOR_TEXT,
    cliHosts(host, cwd),
    cwd
  );
}

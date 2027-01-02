/**
 * The operator operations as CLI commands. Each command parses its input flags, or the
 * operation's JSON input from `--data-file <path|->`, into the operation's input schema, calls
 * the operation every surface calls, and prints its result or its typed refusal. This module
 * owns only the transport: flags (a relative path flag resolved against the working directory),
 * the JSON envelope, the exit code of a refusal, and the host's own part (`OperationHost`): an
 * input default from where it runs. How each result reads as text is `OPERATOR_TEXT`'s, which has
 * every operation.
 */
import { resolve } from 'node:path';
import { bundledSourcePlugins } from '@archon/adapters/sources/bundled';
import { loadStoreSelection } from '@archon/core/config/store-selection';
import { operatorAttentionQueue } from '@archon/core/operations/attention-queue';
import { deleteProject } from '@archon/core/operations/project-delete';
import { setBranchPullRequestSource } from '@archon/core/services/branch-pull-requests';
import * as namedCredentials from '@archon/core/db/named-credentials';
import { moveCodebase, renameCodebase } from '@archon/core/db/codebases';
import { remoteWithoutSshPort } from '@archon/core/services/project-follow';
import * as oauthGrants from '@archon/core/db/oauth-grants';
import * as operatorTokens from '@archon/core/db/operator-tokens';
import { getUserById } from '@archon/core/db/users';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import { reportedDrain, type QueuedStartDrain } from '@archon/core/operations/queued-start-drain';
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
import { handOffRetryDeps } from '@archon/core/operations/hand-off-retry';
import { startRetryDeps } from '@archon/core/operations/start-retry';
import { runRestartDeps } from '@archon/core/operations/run-restart-operation';
import {
  runStartDeps,
  type RunStarted,
  type RunStartRefusal,
} from '@archon/core/operations/run-start-operation';
import { runReader } from '@archon/core/workflows/run-read';
import { installTriggerHost } from '@archon/core/workflows/trigger-host';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { registeredGitHubAppAuth } from '@archon/core/github-auth/process-app';
import { withdrawQueuedStart } from '@archon/core/workflows/queued-launch-source';
import type { RunActor } from '@archon/core/operations/run-authorization';
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import type { IWorkflowStore } from '@archon/workflows/store';
import { callingRunId, cliActor, explainCallingRunUnknown } from '../utils/calling-node';
import { type CliCaller, OPERATOR_CALLER } from '../utils/cli-caller';
import { cliRunAsUser } from '../utils/cli-run-as';
import { pairsValue, wholeNumber } from '../utils/command-flags';
import { cliDoctorHost } from '../utils/doctor-host';
import { cliBranchPullRequestReads, cliPullRequestReader } from '../utils/command-host';
import { fileText, readDataFile, UsageError } from '../utils/data-file';
import { startedHere } from '../utils/workflow-host';
import { writeJsonLine } from '../utils/stdout';
import { inputFlagName } from '../args';
import { inputFlagSpec, missingFlags, operationUsage } from '../routes/operator-operations';
import { operationExit, type CliExit, type OperationExit } from '../utils/exit-codes';
import { printRefusal, type RefusalPrint } from '../utils/print-refusal';
import {
  ATTENTION_CLAIM_OPERATION_TEXT,
  ATTENTION_OPERATION_TEXT,
} from './attention-operation-text';
import { EVENT_WAIT_OPERATION_TEXT } from './event-wait-text';
import { START_OPERATION_TEXT, withdrawnText } from './start-operation-text';
import { TRIGGER_OPERATION_TEXT } from './trigger-operation-text';
import type { WaitingStartStoreRead } from '@archon/core/workflows/waiting-start-read';
import { RUN_OPERATION_TEXT } from './run-operation-text';
import { attentionProject, runsProject, scopedToCwd } from './cwd-project-scope';
import { runListHost, runListText } from './run-list-text';
import { type KeptRunReader, keptRunReader, runGetHost, runGetText } from './workflow-get';
import { RUN_LIST_ENDED_TEXT } from './run-list-ended-text';
import { LIMIT_WAITS_TEXT } from './limit-waits-text';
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
import { refusalInFlagWords } from './refusal-in-flag-words';
import { RULING_OPERATION_TEXT } from './ruling-operation-text';
import { LANDING_OPERATION_TEXT } from './landing-operation-text';
import { OPERATOR_TOKEN_OPERATION_TEXT } from './operator-token-operation-text';
import { OAUTH_GRANT_OPERATION_TEXT } from './oauth-grant-operation-text';
import { WORKFLOW_VALIDATE_TEXT } from './workflow-validate-text';
import { INSTALL_HEALTH_TEXT } from './doctor-text';
import { HOME_OPERATION_TEXT } from './home-operation-text';
import { WHOAMI_OPERATION_TEXT } from './whoami-operation-text';
import { readArchonVersion } from '@archon/git/archon-build';

/** The parsed flags of one invocation, as the CLI's `parseArgs` gives them. */
export type OperationFlags = Record<string, unknown>;

/** What an operation's text reads beside its result: the store, to name a project and say how to act next. */
export type OperationTextStore = Pick<
  IWorkflowStore,
  | 'getWorkflowRun'
  | 'findChildRuns'
  | 'listQueuedStartsOffHosts'
  | 'getProjectByKey'
  | 'listEventsForRuns'
  | 'getResourceStartRequest'
  | WaitingStartStoreRead
>;

/** The call a result answers: its input as the operation ran it, and the flags typed. */
export interface OperationCall<Op extends AnyOperation> {
  input: InputOf<Op>;
  flags: OperationFlags;
}

/**
 * How operation `N` reads as CLI text, without `--json`, where the text depends on the call too,
 * by its flags or its input. Only one whose name is given may have an `exitCode`, and only of the
 * codes `OPERATION_EXITS` declares for it.
 */
export interface OperationCallText<Op extends AnyOperation, N = never> {
  text(result: ResultOf<Op>, store: OperationTextStore, call: OperationCall<Op>): Promise<string>;
  /** A refusal's text, when it says more than `Error: <message>`. */
  refusal?(refusal: RefusalOf<Op>): string;
  /** The exit code of a result, when one is not 0, such as a wait whose deadline came first. */
  exitCode?(result: ResultOf<Op>): OperationExit<N>;
}

/** How operation `N` reads as CLI text when its result alone decides it, as most do. */
export interface OperationText<Op extends AnyOperation, N = never>
  extends OperationCallText<Op, N> {
  text(result: ResultOf<Op>, store: OperationTextStore): Promise<string>;
}

/** The text of every operation of `T`: one left out does not compile. */
export type OperationTexts<T extends OperationTable> = {
  [N in keyof T]: OperationCallText<T[N], N>;
};

/**
 * This host's part in one operation: `input` fills a default the host knows and core does
 * not, such as the working directory's project, into the parsed input. `settle` reads the
 * result before it is printed, and may refuse it instead, by the address's switches (a start
 * `--no-queue` withdrew); `follow` goes on after it is printed and gives the exit code, such as a
 * start followed to its run's end. `refusal` and `failure` give a refusal's or a thrown error's
 * text where the command answers with it on stdout; undefined leaves it to stderr.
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
  refusal?(refusal: RefusalOf<Op>): string | undefined;
  failure?(error: unknown): string | undefined;
}

/** The host's part in whichever operations of `T` have one. */
export type OperationHosts<T extends OperationTable> = {
  [N in keyof T]?: OperationHost<T[N], N>;
};

/** What an operation command reads and writes through: the table's deps, and the store its text reads. */
export type OperationCommandDeps<T extends OperationTable> = TableDeps<T> & {
  store: OperationTextStore;
};

/**
 * How every operator operation reads as CLI text. `runGet`'s text needs the host and the run it
 * read, so `operatorOperationCommand` adds it per call, and does not compile without it.
 */
export const OPERATOR_TEXT: Omit<OperationTexts<OperatorOperations>, 'runGet'> = {
  ...ATTENTION_OPERATION_TEXT,
  ...ATTENTION_CLAIM_OPERATION_TEXT,
  ...EVENT_WAIT_OPERATION_TEXT,
  ...START_OPERATION_TEXT,
  ...TRIGGER_OPERATION_TEXT,
  ...EVENT_OPERATION_TEXT,
  ...RUN_OPERATION_TEXT,
  runList: { text: runListText },
  ...RUN_LIST_ENDED_TEXT,
  ...LIMIT_WAITS_TEXT,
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
  ...WORKFLOW_VALIDATE_TEXT,
  ...INSTALL_HEALTH_TEXT,
  ...HOME_OPERATION_TEXT,
  ...WHOAMI_OPERATION_TEXT,
};

const string = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/**
 * A flag's value as its input key takes it: a path flag's relative path resolved against
 * `cwd` (one starting with `~` is left for the operation to expand), and an integer flag's
 * text as a whole number, whose range is the operation's input schema's to say.
 */
function flagValue(key: string, input: CliInputFlag, value: unknown, cwd: string): unknown {
  if (typeof value !== 'string') return value;
  if (input.kind === 'path') return value.startsWith('~') ? value : resolve(cwd, value);
  return input.kind === 'integer' ? wholeNumber(inputFlagSpec(key, input), value) : value;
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
  const source = await readDataFile(dataFile, cwd);
  try {
    return JSON.parse(source) as unknown;
  } catch {
    // The parser's message quotes a part of the text, and a node can pass its own output here.
    throw new UsageError(`--data-file is not JSON: ${String(source.length)} characters read`);
  }
}

/** Print a result, then follow it when the host does, and give the command's exit code. */
async function finish<Op extends AnyOperation, N extends string>(
  name: N,
  result: ResultOf<Op>,
  context: {
    json: boolean | undefined;
    text: OperationCallText<Op, N>;
    host: OperationHost<Op, N> | undefined;
    store: OperationTextStore;
    call: OperationCall<Op>;
  }
): Promise<CliExit> {
  const { json, text, host, store, call } = context;
  if (json) await writeJsonLine({ ok: true, ...result });
  else console.log(await text.text(result, store, call));
  if (host?.follow !== undefined)
    return operationExit(name, await host.follow(result, call.flags, json));
  return text.exitCode === undefined ? 0 : operationExit(name, text.exitCode(result));
}

/** How a refusal reads as text: the host's answer on stdout, or else the operation's on stderr. */
function refusalPrint<Op extends AnyOperation, N extends string>(
  refusal: RefusalOf<Op>,
  text: OperationCallText<Op, N>,
  host: OperationHost<Op, N> | undefined
): RefusalPrint {
  const answer = host?.refusal?.(refusal);
  return answer === undefined ? { text: text.refusal?.(refusal) } : { text: answer, to: 'stdout' };
}

/**
 * Run operation `name` of `table` from the CLI: 0 when it did what was asked (or the code its
 * text gives the result), 2 for a typed refusal, 1 for a usage error. A failure throws to the CLI's error handler.
 * `cwd` is the directory a relative path flag resolves against.
 */
export async function runOperationCommand<T extends OperationTable, N extends keyof T & string>(
  table: T,
  texts: Pick<OperationTexts<T>, N>,
  deps: OperationCommandDeps<T>,
  name: N,
  flags: OperationFlags,
  json: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
  hosts: OperationHosts<T> = {},
  cwd: string = process.cwd(),
  caller: CliCaller = OPERATOR_CALLER
): Promise<CliExit> {
  const operation = table[name];
  const text: OperationCallText<T[N], N> = texts[name];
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
  let input: InputOf<T[N]> | undefined;
  let invoked: Awaited<ReturnType<typeof invokeOperation<T[N]>>>;
  try {
    invoked = await invokeOperation(
      operation,
      depsOf(table, deps, name),
      raw,
      actor,
      'cli',
      async parsed => (input = host?.input === undefined ? parsed : await host.input(parsed))
    );
  } catch (error) {
    const said = json ? undefined : host?.failure?.(error);
    if (said === undefined) throw explainCallingRunUnknown(error);
    console.log(said);
    return 1;
  }
  const outcome =
    invoked.ok && host?.settle !== undefined ? await host.settle(invoked.result, flags) : invoked;
  if (!outcome.ok) {
    const refusal = refusalInFlagWords(outcome.refusal, operation, raw, flags, cwd);
    return printRefusal(refusal, json, refusalPrint(refusal, text, host));
  }
  // An operation that answered ran, and it runs on the input it was handed above.
  const call = { input: input as InputOf<T[N]>, flags };
  return finish(name, outcome.result, { json, text, host, store: deps.store, call });
}

/** The CLI host's part in the operator operations. */
function cliHosts(
  host: WorkflowHost,
  cwd: string,
  flags: OperationFlags,
  json: boolean | undefined,
  reads: KeptRunReader
): OperationHosts<OperatorOperations> {
  return {
    runStart: {
      settle: async (result, flags) =>
        flags['no-queue'] === true && result.status === 'queued'
          ? await refuseQueuedStart(host, result)
          : { ok: true, result },
      // `--json` prints the start alone: a transcript after it would break the one JSON line.
      // The workflow's ignored keys and removal notice go to stderr either way.
      follow: async (result, flags, json) => {
        const { printStartWarnings } = await import('./workflow-run-preflight');
        const sayWarnings = (runId: string): Promise<void> => printStartWarnings(host, runId);
        if (json || flags['no-follow'] === true) {
          // A start still to be prepared has no run id and no frozen definition to read.
          if (result.runId !== null) await sayWarnings(result.runId);
          return 0;
        }
        const { followStartedRun } = await import('./workflow-run-follow');
        return followStartedRun(host, result, cwd, callingRunId(), sayWarnings);
      },
    },
    attentionFeed: {
      input: input =>
        scopedToCwd(
          host,
          cwd,
          input,
          attentionProject,
          '--wait',
          '`archon workflow attention` without --wait shows the whole install from here.'
        ),
    },
    runGet: runGetHost(host, cwd, reads),
    runList: runListHost(host, cwd, flags, json),
    runListEnded: {
      input: input =>
        scopedToCwd(
          host,
          cwd,
          input,
          runsProject,
          '--since',
          'or name another project with --project.'
        ),
    },
    runListLimitWaits: {
      input: input =>
        scopedToCwd(
          host,
          cwd,
          input,
          runsProject,
          'workflow limit-waits',
          'or name another project with --project.'
        ),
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
  return {
    ok: false,
    refusal: {
      code: 'refused',
      message: `The start of workflow '${start.workflowName}' was refused: ${reason}. ${withdrawnText(withdrawn)}`,
      startId: start.startId,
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
 * start reads the trusted forge env, so the drain builds its own executing host. Only such a
 * host loads the GitHub App settings, so bad ones first throw here, after the write.
 */
function drainInstallStarts(forgeTrustedEnv: NodeJS.ProcessEnv): Promise<QueuedStartDrain> {
  return reportedDrain(async () => {
    const [{ createCliWorkflowHost }, { spawnAdmitted }, { drainInstallHosts }] = await Promise.all(
      [
        import('../utils/workflow-host'),
        import('../utils/spawn-admitted'),
        import('../utils/install-hosts'),
      ]
    );
    const host = await createCliWorkflowHost({ forgeTrustedEnv });
    return drainInstallHosts(host, {
      dispatch: (requestId, hostId) => spawnAdmitted(host, requestId, hostId),
    });
  });
}

/**
 * The install the backup operations read, as the CLI sees it, and the user row whose role the
 * table reads for an admin-only operation: `archon update` takes its pre-upgrade backup through
 * the same deps. The table asks `userOf` only of a user, which the CLI acts as only for a chat member's
 * turn credential (`CliCaller`); the operator it lets through without asking.
 */
export async function cliInstallDeps(): Promise<HomeBackupDeps & PermissionDeps> {
  return { install: homeBackupInstall(readArchonVersion()), userOf: getUserById };
}

/**
 * A move on the file store, which cannot write a registration: refused when there is one to
 * write, a path or a remote. Otherwise it changes nothing, and `projectMove` goes on to reconnect
 * the project's worktrees.
 */
function moveOnFileStore(
  codebases: WorkflowHost['records']['codebases']
): OperatorDeps['projects']['moveProject'] {
  return async (id, path) => {
    const project = await codebases.getCodebase(id);
    if (project?.default_cwd === path && (await remoteWithoutSshPort(project, path)) === null)
      return {};
    throw new FileStoreUnsupportedError('project move');
  };
}

/**
 * The CLI's projects: registration works on either store; rename, move and removal are SQL-only.
 * A clone authenticates with the GitHub App where this process brought it up, as `archon chat`
 * does, and with the ambient Git credentials otherwise.
 */
async function cliProjectDeps(host: WorkflowHost): Promise<OperatorDeps['projects']> {
  const files = (await loadStoreSelection()) === 'files';
  return {
    codebases: host.records.codebases,
    renameProject: files ? refuseOnFileStore('project rename') : renameCodebase,
    isolation: host.records.isolation,
    moveProject: files ? moveOnFileStore(host.records.codebases) : moveCodebase,
    deleteProject: files ? refuseOnFileStore('project removal') : deleteProject,
    githubAppAuth: registeredGitHubAppAuth() ?? undefined,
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
  // A CLI wakes no runs, so an answer reports whether a waker on the install does.
  const hostWaking = 'wakes_none';
  // Set here and not in `loadRoute`: only the caller knows the environment that may name the
  // plugins, and every CLI path to a worktree cleanup builds these deps.
  setBranchPullRequestSource(cliBranchPullRequestReads(forgeTrustedEnv));
  return {
    queue: operatorAttentionQueue(host.deps.store, host.records.isolation, hostWaking),
    operations: host.operations,
    turnGithub: host.deps,
    projects: await cliProjectDeps(host),
    runTargets: { store: host.deps.store, codebases: host.records.codebases },
    workflowCheck: {
      codebases: host.records.codebases,
      users: host.records.users,
      getUserAiPrefs: host.deps.getUserAiPrefs,
      // Loaded only when a checked pack needs a forge operation.
      discoverForgePlugins: async () =>
        (await import('./forge')).discoverInstalledForgePlugins(forgeTrustedEnv),
    },
    events: {
      bundled: bundledSourcePlugins,
      codebases: host.records.codebases,
      store: host.deps.store,
    },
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
    runReads: runReader({ store: host.deps.store, ...host.records }),
    runLists: { store: host.deps.store },
    runCleanup: { store: host.deps.store },
    startRepairs: { store: host.deps.store },
    holds: {
      store: host.deps.store,
      codebases: host.records.codebases,
      readPullRequest: cliPullRequestReader(forgeTrustedEnv),
    },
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
    installHealth: cliDoctorHost,
    // A retry's starts are prepared here, before the operation reads them back.
    ...startRetryDeps(host, bundledSourcePlugins, startedHere(host, 'start_retry')),
    ...handOffRetryDeps(host, startedHere(host, 'trigger_retry_hand_off')),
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
 * Operator operation `name` from its CLI route, on a workflow host of its own. A signal
 * continues the run it is recorded on in this process, so it builds a host that executes
 * workflows. A start this process prepares (`workflow run` and `item order`, whose preparation
 * fetches the project's base with the forge credential) builds one that prepares only. Either
 * way a misconfigured GitHub App fails before anything is written.
 */
export async function cliOperatorOperation(
  name: OperatorOperationName,
  flags: OperationFlags,
  json: boolean | undefined,
  context: {
    forgeTrustedEnv: NodeJS.ProcessEnv;
    cwd: string;
    caller: CliCaller;
  }
): Promise<CliExit> {
  const { createCliWorkflowHost } = await import('../utils/workflow-host');
  const { forgeTrustedEnv, cwd, caller } = context;
  // As `archon doctor`: its checks would create a database in an install that keeps files.
  if (name === 'installHealth' && (await loadStoreSelection()) === 'files')
    throw new FileStoreUnsupportedError('home doctor');
  const execution =
    name === 'waitSignal'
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
  const runReads = keptRunReader(operator.runReads);
  return runOperationCommand(
    operatorOperations,
    { ...OPERATOR_TEXT, runGet: runGetText(host, runReads) },
    { ...operator, runReads, store: host.deps.store },
    name,
    flags,
    json,
    process.env,
    cliHosts(host, cwd, flags, json, runReads),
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
    OPERATOR_TEXT,
    deps,
    'runStart',
    flags,
    json,
    process.env,
    cliHosts(host, cwd, flags, json, keptRunReader(operator.runReads)),
    cwd
  );
}

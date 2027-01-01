/**
 * The CLI after process boot: parse argv, apply the output policy, gate the
 * project, route to a command and map its outcome to an exit code. `cli.ts`
 * owns the boot (env loading, the pipe-safe console, the drained exit) and
 * calls `runCli` with the env it loaded; a test calls it the same way.
 */
import { writeJsonLine } from './utils/stdout';
import { availableWords, rejectFlags, rejectInDryRun, rejectWords } from './dispatch-guards';
import { declaredCommand, MEMBER_OPEN_READS, modeOf, openToMember } from './accepted-flags';
import type { CallerRefusal } from './help-table/command-refusals';
import { CommandRefused, printRefusal } from './utils/print-refusal';
import { WrongUse } from './utils/wrong-use';
import {
  commandExit,
  resolveCliExitCode,
  type CliExit,
  type PlainExit,
  type RunFailedExit,
} from './utils/exit-codes';
import { trackerExit } from './utils/tracker-exit';
import { writesScheduleLog } from './triggers/schedule-log';
import { parseArgs } from 'util';
import { cliArgOptionsServing } from './args';
import { cliStartStore, shouldReportCliStart } from './utils/cli-start-telemetry';
import { leavesHomeUntouched } from './utils/home-untouched';
import { resolve } from 'path';
import { existsSync } from 'fs';
import {
  type CliRouteContext,
  fail,
  failWrongUse,
  getLog,
  printHelpFor,
  printUsageFor,
  unservedCommand,
} from './routes/context';
import {
  closeDb,
  markDatabaseRouteLoaded,
  registerProviders,
  usesDatabaseStore,
} from './routes/route-loader';
import * as routes from './routes/commands';
import * as workflowRoutes from './routes/workflow';
import {
  operatorCliOperations,
  runOperation,
  type CliOperations,
} from './routes/operator-operations';
import {
  setLogDestination,
  setLogLevel,
  checkForUpdate,
  takeCachedUpdateNotice,
  BUNDLED_IS_BINARY,
  BUNDLED_VERSION,
  shutdownTelemetry,
  captureArchonStarted,
  getArchonHome,
  refreshCompiledInstallManifest,
} from '@archon/paths';
import { canonicalPath } from '@archon/paths/canonical-path';
import { envLogLevel, type LogLevel } from '@archon/paths/logger';
import { setOperatorOutput } from '@archon/paths/operator-warning';
import { TURN_CREDENTIAL_ENV } from '@archon/paths/turn-credential-env';
import { type CliCaller, OPERATOR_CALLER } from './utils/cli-caller';

/** The environments the process boot resolved for one invocation. */
export interface CliEnv {
  /** process.env as the CLI inherited it, before Archon's env files loaded. */
  inheritedEnv: NodeJS.ProcessEnv;
  /** What loadCliEnv returned: the env a forge plugin may trust. */
  forgeTrustedEnv: NodeJS.ProcessEnv;
}

function printUpdateNotice(): void {
  try {
    const result = takeCachedUpdateNotice(BUNDLED_VERSION);
    if (result) {
      process.stderr.write(
        `Update available: v${result.currentVersion} → v${result.latestVersion}\n` +
          'Update: archon update\n' +
          `Release notes: ${result.releaseUrl}\n` +
          'Updating Archon: https://archon.diy/getting-started/updating/\n'
      );
    }
  } catch (err) {
    getLog().debug({ err }, 'update_check.notice_failed');
  }
}

/**
 * Detect a request for version output. Treats `--version`, `-V`, and the
 * single-dash typo `-version` as version flags anywhere in argv. `-v` keeps
 * its role as the short alias for `--verbose`, except when used alone — then
 * it falls back to version output to match the convention used by node, npm,
 * bun, and most other CLIs.
 */
function isVersionRequest(args: string[]): boolean {
  if (args.length === 1 && args[0] === '-v') return true;
  return args.some(arg => arg === '--version' || arg === '-V' || arg === '-version');
}

interface ParsedCliArgs {
  values: Record<string, unknown>;
  positionals: string[];
}

/**
 * Runs one invocation after process boot, serving `operations` beside the commands: the
 * operator table, unless a test hands it a fixture table.
 * Returns exit code (0 = success, non-zero = failure)
 */
export async function runCli(
  args: string[],
  env: CliEnv,
  operations: CliOperations = operatorCliOperations
): Promise<number> {
  // Until the output policy knows the command, and for the answers below that never reach it.
  setLogLevel(envLogLevel() ?? 'silent');
  // Anonymous startup event (self-gates on opt-out, sent once per day). Emitted
  // before any early return so every invocation — including bare `archon`,
  // `--help`, and `--version` — can count; `serve` and detached run owners are counted
  // by another process (see shouldReportCliStart). Each early-return path below
  // flushes via shutdownTelemetry(); the main command path flushes in its finally.
  if (shouldReportCliStart(args, process.env))
    captureArchonStarted({ surface: 'cli', store: await cliStartStore() });

  if (args.length === 0) return await printIndexHelp();

  // Version flag aliases bypass option parsing and the git-repo check so
  // `archon --version` works the same as `archon version` from any directory.
  if (isVersionRequest(args)) return await runVersionRequest(args.includes('--json'));

  const parsed = await parseCliArgs(args, operations);
  if (typeof parsed === 'number') return parsed;
  return await runParsedCommand(parsed, args, env, operations);
}

/** Bare `archon`: show the help index and exit successfully. */
async function printIndexHelp(): Promise<PlainExit> {
  refreshCompiledInstallManifest(BUNDLED_IS_BINARY, process.execPath, BUNDLED_VERSION);
  await printUsageFor();
  await shutdownTelemetry();
  return 0;
}

async function runVersionRequest(json: boolean): Promise<PlainExit> {
  try {
    // These spellings never reach the flag check, so it is asked here for `archon version`.
    const refusal = json ? rejectFlags(['version'], { json }) : undefined;
    if (refusal !== undefined) return await fail(json, refusal);
    refreshCompiledInstallManifest(BUNDLED_IS_BINARY, process.execPath, BUNDLED_VERSION);
    const { versionCommand } = await import('./commands/version');
    await versionCommand();
    return 0;
  } finally {
    await shutdownTelemetry();
    await closeDb();
  }
}

/** A compiled binary records its install, except for a command that leaves the home untouched. */
function refreshInstallManifest(args: readonly string[]): void {
  if (!leavesHomeUntouched(args))
    refreshCompiledInstallManifest(BUNDLED_IS_BINARY, process.execPath, BUNDLED_VERSION);
}

/**
 * Parses argv, or reports the rejection and returns its exit code. The help after it is that of
 * the command typed, or, where the words name none, the words that could follow. They are not
 * called unknown: a word after a mistyped flag may be its value.
 */
async function parseCliArgs(
  args: string[],
  { declarations }: CliOperations
): Promise<ParsedCliArgs | 1> {
  const config = { args, options: cliArgOptionsServing(declarations), allowPositionals: true };
  try {
    return parseArgs({
      ...config,
      // Strict mode rejects unknown flags so a mistyped option (e.g. `--dry-run`)
      // errors here instead of being silently dropped before command validation.
      strict: true,
    });
  } catch (error) {
    const err = error as Error;
    // parseArgs rejected before values.json was bound, so derive the flag
    // from raw argv to honor the --json stdout contract.
    const json = args.includes('--json');
    if (json) setLogLevel('silent');
    refreshInstallManifest(args);
    const { positionals } = parseArgs({ ...config, strict: false });
    const { path, runs } = declaredCommand(positionals, declarations);
    const refusal = `Error parsing arguments: ${err.message}`;
    await fail(json, json || runs ? refusal : `${refusal}\n${availableWords(path, declarations)}`);
    if (!json && runs) await printUsageFor(path);
    await shutdownTelemetry();
    return 1;
  }
}

/**
 * The command modes, as `modeOf` names them, whose process keeps its log records: each runs on,
 * or executes a run in its own process, where the log is the only trace. `workflow wake` and
 * `workflow signal` continue the run they wake. A scheduled job keeps them too
 * (`writesScheduleLog`).
 */
const RECORD_KEEPING_MODES: readonly string[] = [
  'serve',
  'workflow attention --watch',
  'workflow wake',
  'workflow signal',
  'start execute',
  'workflow run --internal-resume-run',
];

/** What decides an invocation's log level: its mode's path, its flags and its surroundings. */
interface LogLevelInput {
  path: string | undefined;
  values: Readonly<Record<string, unknown>>;
  /** The level the operator set in LOG_LEVEL. */
  explicit: LogLevel | undefined;
  /** Whether a scheduler started this process, with its output in the job's log. */
  scheduled: boolean;
}

/** Whether this process keeps its records; any other answers and ends. */
function keepsRecords({ path, values, scheduled }: LogLevelInput): boolean {
  if (path === 'serve' && values['download-only'] === true) return false;
  return scheduled || (path !== undefined && RECORD_KEEPING_MODES.includes(path));
}

/**
 * The level an invocation logs at. A command that answers and ends writes no records unless
 * `--verbose` or LOG_LEVEL asks for them: a record before its answer reads as a crash.
 */
export function commandLogLevel(input: LogLevelInput): LogLevel {
  const { path, values, explicit } = input;
  const keeps = keepsRecords(input);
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

/**
 * Applies `commandLogLevel`, and prints what a command that answers and ends would only have
 * logged (`tellOperator`). `--json` is silent about it, and a process that keeps its records
 * has it there.
 */
function applyOutputPolicy(
  { values, positionals }: ParsedCliArgs,
  { declarations }: CliOperations
): void {
  const input: LogLevelInput = {
    path: modeOf(positionals, values, declarations)?.path,
    values,
    explicit: envLogLevel(),
    scheduled: writesScheduleLog(getArchonHome()),
  };
  // The server's logs are its output, as when it runs directly.
  if (input.path === 'serve') setLogDestination('stdout');
  setLogLevel(commandLogLevel(input));
  setOperatorOutput(
    values.json || keepsRecords(input)
      ? undefined
      : text => {
          console.error(`Warning: ${text}`);
        }
  );
}

/**
 * A compiled binary tells a human who starts or resumes a run that a newer release exists;
 * a source build, `--quiet` and `--json` output never carry the notice.
 */
export function shouldShowUpdateNotice(
  isBinary: boolean,
  values: Record<string, unknown>,
  command: string | undefined,
  subcommand: string | undefined
): boolean {
  return (
    isBinary &&
    !values.quiet &&
    !values.json &&
    command === 'workflow' &&
    (subcommand === 'run' || subcommand === 'resume')
  );
}

/**
 * Runs one parsed invocation. This is the single owner of command error
 * mapping and of the cleanup every command path runs on its way out.
 */
async function runParsedCommand(
  { values, positionals }: ParsedCliArgs,
  args: readonly string[],
  { inheritedEnv, forgeTrustedEnv }: CliEnv,
  operations: CliOperations
): Promise<CliExit | RunFailedExit> {
  const command = positionals[0];
  const subcommand = positionals[1];
  const json = values.json as boolean | undefined;
  const turnCredential = takeTurnCredential(inheritedEnv, forgeTrustedEnv);
  // Apply output policy before install discovery: its best-effort debug logs
  // must never prefix a machine-readable response.
  applyOutputPolicy({ values, positionals }, operations);
  refreshInstallManifest(args);

  // Before help, so `--help` on a word that names no command does not answer as if it did.
  const unknown = rejectWords(positionals, values, operations.declarations);
  if (unknown !== undefined) {
    await fail(json, unknown);
    await shutdownTelemetry();
    return 1;
  }

  // Handle help flag — route through the scoped renderer using the already-
  // parsed positionals so `archon <command> [--subcommand] --help` shows only
  // the matching slice instead of the full index.
  if (values.help) {
    await printHelpFor(positionals, values);
    await shutdownTelemetry();
    return 0;
  }

  // A flag the command does not read is refused before anything opens, as a parse error is,
  // so a mistaken flag cannot start work with its value dropped.
  const refusal = rejectFlags(positionals, values, operations.declarations);
  if (refusal) {
    await fail(json, refusal);
    if (!json) await printUsageFor(positionals, values);
    await shutdownTelemetry();
    return 1;
  }

  const showUpdateNotice = shouldShowUpdateNotice(BUNDLED_IS_BINARY, values, command, subcommand);
  if (showUpdateNotice) void checkForUpdate(BUNDLED_VERSION);

  const cwdValue = values.cwd;
  const cwd = resolve(typeof cwdValue === 'string' ? cwdValue : process.cwd());
  try {
    const caller = await resolveCaller(turnCredential, json);
    if (typeof caller === 'number') return caller;
    return await dispatchCommand(operations, {
      values,
      positionals,
      command,
      subcommand,
      cwd,
      effectiveCwd: cwd,
      json,
      inheritedEnv,
      forgeTrustedEnv,
      caller,
    });
  } catch (error) {
    return await reportCommandError(error as Error, json, { values, positionals });
  } finally {
    if (showUpdateNotice) printUpdateNotice();
    // Before the database closes: a run this process changed may owe its item's tracker.
    await trackerExit.syncIfOwed(forgeTrustedEnv);
    // Flush queued telemetry events before the CLI process exits.
    // Short-lived CLI commands lose buffered events if shutdown() is skipped.
    await shutdownTelemetry();
    // Always close database connection
    await closeDb();
  }
}

/**
 * The chat turn credential this invocation inherited, removed from every env it could pass
 * on: the credential dies with its turn, so a detached run owner, a node's subprocess or a
 * resumed run that inherited it would fail later. Read from the inherited env, so Archon's
 * env files cannot supply one. An empty value is none, as for any env key a Bun child clears.
 */
function takeTurnCredential(
  inheritedEnv: NodeJS.ProcessEnv,
  forgeTrustedEnv: NodeJS.ProcessEnv
): string | undefined {
  const token = inheritedEnv[TURN_CREDENTIAL_ENV];
  for (const env of [process.env, inheritedEnv, forgeTrustedEnv]) delete env[TURN_CREDENTIAL_ENV];
  return token === '' ? undefined : token;
}

/**
 * Who this invocation acts as: the operator, or the chat member a live turn credential names.
 * A credential that cannot be verified (unknown, revoked, expired, or an install without a
 * database to hold it) is refused, never read as the operator.
 */
async function resolveCaller(
  token: string | undefined,
  json: boolean | undefined
): Promise<CliCaller | PlainExit> {
  if (token === undefined) return OPERATOR_CALLER;
  if (await usesDatabaseStore()) {
    markDatabaseRouteLoaded();
    const { turnCredentialActor } = await import('@archon/core/db/operator-tokens');
    const actor = await turnCredentialActor(token);
    if (actor !== null) return { kind: 'member', actor };
  }
  return await fail(
    json,
    `Error: This chat turn's credential (${TURN_CREDENTIAL_ENV}) is no longer valid, so nothing was run. Ask in chat again.`
  );
}

/** Why a chat member may not run this command, or undefined when they, or the operator, may. */
function memberRefusal(operations: CliOperations, ctx: CliRouteContext): CallerRefusal | undefined {
  if (ctx.caller.kind === 'operator') return undefined;
  const mode = modeOf(ctx.positionals, ctx.values, operations.declarations);
  if (mode !== undefined && openToMember(mode)) return undefined;
  const reads = MEMBER_OPEN_READS.map(read => `archon ${read}`).join(', ');
  return {
    code: 'not_permitted',
    message:
      `'${ctx.positionals.join(' ')}' is not available under a chat turn's credential (${TURN_CREDENTIAL_ENV}). ` +
      `A chat assistant may run the operations on the operator table, as the user it chats with, and these reads: ${reads}.`,
  };
}

/**
 * Why whoever makes this call may not run its command, or undefined when they may: a chat member
 * (`memberRefusal`), or code that a dry run or a fixture executes (`rejectInDryRun`).
 */
async function callerRefusal(
  operations: CliOperations,
  ctx: CliRouteContext
): Promise<CallerRefusal | undefined> {
  const refusal = memberRefusal(operations, ctx);
  if (refusal !== undefined || !process.env.ARCHON_NODE_EXECUTION) return refusal;
  // Imported here: the CLI startup import boundary keeps `@archon/core` out of startup.
  const { readCallingSimulation } = await import('./utils/calling-node');
  if (readCallingSimulation(process.env) === undefined) return undefined;
  return rejectInDryRun(ctx.positionals, ctx.values, operations.declarations);
}

async function reportCommandError(
  err: Error,
  json: boolean | undefined,
  { values, positionals }: ParsedCliArgs
): Promise<CliExit | RunFailedExit> {
  if (err instanceof CommandRefused) return await printRefusal(err.refusal, json, err.print);
  if (err instanceof WrongUse) return await failWrongUse(json, positionals, values, err.detail);
  // A detached child reports its run's own failure with a reserved status so its
  // launcher can tell that apart from a child that died before the run started.
  const exitCode = resolveCliExitCode(err);
  if (json) {
    await writeJsonLine({ ok: false, error: err.message });
    return exitCode;
  }
  console.error(`Error: ${err.message}`);
  if (process.env.DEBUG) {
    console.error(err.stack);
  }
  return exitCode;
}

/** A file-store install must be configured validly before any workflow, trigger or start command runs. */
async function assertFileStoreIfNeeded({
  command,
  subcommand,
  positionals,
}: CliRouteContext): Promise<void> {
  // `workflow wake schedule` installs an OS timer and never opens the store or a provider.
  const wakeSchedule =
    command === 'workflow' && subcommand === 'wake' && positionals[2] === 'schedule';
  if (
    (command === 'workflow' || command === 'trigger' || command === 'start') &&
    !wakeSchedule &&
    !(await usesDatabaseStore())
  ) {
    // Provider concurrency caps are validated against registered providers.
    await registerProviders();
    const { assertFileStoreConfiguration } = await import('@archon/core/config/store-selection');
    await assertFileStoreConfiguration();
  }
}

/** Routes the commands that run before the project gate, then gates and routes the rest. */
async function dispatchCommand(operations: CliOperations, ctx: CliRouteContext): Promise<CliExit> {
  const { command, subcommand } = ctx;
  // First: every route below, the early ones included, is one some callers may not reach.
  const refusal = await callerRefusal(operations, ctx);
  if (refusal !== undefined) return await printRefusal(refusal, ctx.json);
  await assertFileStoreIfNeeded(ctx);

  if (command === 'forge') return commandExit('forge', await routes.runForge(ctx));
  if (command === 'script') return await routes.runScript(ctx);
  if (command === 'workflow' && subcommand === 'wake') {
    const { runWorkflowContinuation } = await import('./routes/workflow-continuation');
    return commandExit('workflow wake', await runWorkflowContinuation(ctx));
  }
  if (command === 'continue') return await routes.runRemovedContinue(ctx);
  if (command === 'provider') return await routes.runProvider(ctx);
  if (command === 'plugin') return await routes.runPlugin(ctx);
  // Reads the pack from --cwd as discovery finds it; the checkout need not be registered.
  if (command === 'pack') return await routes.runPack(ctx);
  // Note: orphaned run cleanup moved to `workflow cleanup` command only.
  // Running it on every CLI startup killed parallel workflow runs (all
  // 'running' status rows were marked failed by each new process).

  if (command === 'workflow' && subcommand === 'test') {
    return await workflowRoutes.runWorkflowTest(ctx);
  }
  if (command === 'workflow' && subcommand === 'types') {
    return await workflowRoutes.runWorkflowTypes(ctx);
  }
  const ungated = ungatedWorkflowRoute(ctx);
  if (ungated !== undefined) return await ungated();

  const effectiveCwd = await resolveEffectiveCwd(ctx, operations);
  if (typeof effectiveCwd === 'number') return effectiveCwd;
  return await dispatchGatedCommand(operations, { ...ctx, effectiveCwd });
}

/**
 * The `workflow` commands that read no working project, routed before the gate: a resume's
 * detached owner continues the run its id names, from the run's own record, and `try` names
 * its project and source in its flags.
 */
function ungatedWorkflowRoute({
  command,
  subcommand,
  ...ctx
}: CliRouteContext): (() => Promise<CliExit>) | undefined {
  const route = { command, subcommand, ...ctx };
  if (command === 'workflow' && subcommand === 'run' && ctx.values['internal-resume-run'])
    return async () => {
      const { runResumeOwner } = await import('./routes/workflow-run');
      return await runResumeOwner(await workflowRoutes.loadWorkflowCommands(route));
    };
  if (command === 'workflow' && subcommand === 'try')
    return async () => {
      const { runWorkflowTry } = await import('./routes/workflow-run');
      return await runWorkflowTry(await workflowRoutes.loadWorkflowCommands(route));
    };
  return undefined;
}

// Commands that don't require git repo validation
const NO_GIT_COMMANDS = [
  'state',
  'metrics',
  // The home report covers the whole install and never reads the working project.
  'home',
  'tracker',
  'trigger',
  'start',
  // The event files are the install's.
  'event',
  'hold',
  // The update acts on the checkout this CLI runs from, never the working directory.
  'update',
  // The documentation is this build's.
  'docs',
  'version',
  'help',
  'setup',
  'chat',
  'serve',
  'skill',
  'doctor',
  'telemetry',
  'auth',
  'user',
  'ai',
  'project',
  // Isolation commands act on every registered project and never read the working directory.
  'isolation',
];

/** Item reads and writes that take their item and project from `--item-of <run-id>`. */
const ITEM_OF_SUBCOMMANDS = ['runs'];

/**
 * Reads of one run by id. A full run id names one run in the whole store, and
 * `--chat-project-id` names the project, so either needs no directory and skips the gate.
 * A short prefix goes through the gate, so it resolves in the project `workflow runs`
 * lists from the same directory, and is refused with a request for the full id where the
 * gate finds no project. `wait --item` resolves its item in the project, so it is not one.
 */
const BY_ID_READS = ['get', 'logs', 'artifacts', 'wait'];
function isByIdRead({ command, subcommand, values }: CliRouteContext): boolean {
  return (
    command === 'workflow' && BY_ID_READS.includes(subcommand ?? '') && values.item === undefined
  );
}

function requiresGitRepo(
  { command, subcommand, positionals, values }: CliRouteContext,
  operations: CliOperations
): boolean {
  // `--all` reads the whole install, so it needs no directory; the flag check has already
  // refused it on a command that does not read it. `workflow attention` resolves its own
  // scope: `--all`, `--project`, or the working directory's project, which need not be
  // registered or a git repository. `workflow notice` acts on the run its environment
  // names, wherever the node runs, and so does an `--item-of` read or write or a `result
  // --project-of` read, which `archon:script` makes from any directory.
  if (NO_GIT_COMMANDS.includes(command ?? '')) return false;
  // An operator operation's scope is its input, never the working project.
  if (modeOf(positionals, values, operations.declarations)?.kind === 'operation') return false;
  if (command !== 'workflow') return true;
  if (values.all === true) return false;
  if (subcommand === 'attention' || subcommand === 'notice') return false;
  if (subcommand === 'result' && values['project-of'] !== undefined) return false;
  return !(values['item-of'] !== undefined && ITEM_OF_SUBCOMMANDS.includes(subcommand ?? ''));
}

/** The project gate: the directory a command acts on, or the exit code of its refusal. */
async function resolveEffectiveCwd(
  ctx: CliRouteContext,
  operations: CliOperations
): Promise<string | PlainExit> {
  const { command, subcommand, values, cwd, json } = ctx;
  if (!requiresGitRepo(ctx, operations)) return cwd;
  if (isByIdRead(ctx)) {
    const runId = ctx.positionals[2];
    if (values['chat-project-id'] !== undefined) return cwd;
    // Imported here: the CLI startup import boundary keeps `@archon/core` out of startup.
    const { isFullRunId } = await import('@archon/core/workflows/run-id');
    if (runId !== undefined && isFullRunId(runId)) return cwd;
  }
  if (!existsSync(cwd)) {
    return await fail(json, `Error: Directory does not exist: ${cwd}`);
  }

  const realCwd = await canonicalPath(cwd);
  // A dry run reads the workflows where it runs, registered or not: it starts nothing.
  if (command === 'workflow' && subcommand === 'dry-run') {
    const { resolveDiscoveryCwd } = await import('./utils/project-cwd');
    return await resolveDiscoveryCwd(realCwd);
  }
  return await resolveRegisteredCwd(ctx, realCwd);
}

async function resolveRegisteredCwd(
  ctx: CliRouteContext,
  realCwd: string
): Promise<string | PlainExit> {
  const databaseLookup = await usesDatabaseStore();
  try {
    if (databaseLookup) markDatabaseRouteLoaded();
    const { createCliCommandHost } = await import('./utils/command-host');
    const { resolveCodebaseForPath } = await import(
      '@archon/core/services/codebase-checkout-resolver'
    );
    const host = await createCliCommandHost();
    const { codebase, repoRoot } = await resolveCodebaseForPath(realCwd, host.records.codebases);
    if (!repoRoot && codebase?.kind !== 'folder') {
      if (isByIdRead(ctx)) return await refuseShortRunId(ctx);
      // Its document says what it listed (`project: null`); the text stays refused here.
      if (ctx.command === 'workflow' && ctx.subcommand === 'status' && ctx.json) return realCwd;
      return await fail(
        ctx.json,
        'Error: Not in a git repository.\n' +
          'Register this folder as a project: archon project add --path <dir> --folder.'
      );
    }
    return codebase?.kind === 'folder' ? codebase.default_cwd : (repoRoot ?? realCwd);
  } catch (error) {
    return await fallBackToRepoRoot(ctx, realCwd, error as Error);
  }
}

/** A short prefix read where the gate finds no project to resolve it in. */
async function refuseShortRunId(ctx: CliRouteContext): Promise<PlainExit> {
  const { shortRunIdNeedsProject } = await import('./commands/workflow-shared');
  return await fail(ctx.json, `Error: ${shortRunIdNeedsProject(ctx.positionals[2] ?? '')}`);
}

/** Workflow discovery still works in an unverifiable checkout when its git root is known. */
async function fallBackToRepoRoot(
  { command, subcommand, json }: CliRouteContext,
  realCwd: string,
  error: Error
): Promise<string | PlainExit> {
  if (command === 'validate' || (command === 'workflow' && subcommand === 'list')) {
    const { findRepoRoot } = await import('@archon/git');
    const repoRoot = await findRepoRoot(realCwd);
    if (repoRoot) return repoRoot;
  }
  return await fail(json, `Error: Could not verify project registration: ${error.message}`);
}

async function dispatchGatedCommand(
  operations: CliOperations,
  ctx: CliRouteContext
): Promise<CliExit> {
  const { command, subcommand } = ctx;
  // Every operator operation is routed from its entry's CLI address, ahead of the commands,
  // each over a workflow host it builds.
  const mode = modeOf(ctx.positionals, ctx.values, operations.declarations);
  if (mode?.kind === 'operation') {
    const route = await workflowRoutes.loadWorkflowCommands(ctx);
    return await runOperation(route, operations, mode.name);
  }
  switch (command) {
    case 'state':
      return commandExit('state', await routes.runState(ctx));
    case 'metrics':
      return commandExit('metrics', await routes.runMetrics(ctx));
    case 'home':
      return await routes.runHome(ctx);
    case 'tracker':
      return await routes.runTracker(ctx);
    case 'trigger':
      return await routes.runTrigger(ctx);
    case 'start':
      return await routes.runStart(ctx);
    case 'event':
      return await routes.runEvent(ctx);
    case 'update':
      return await routes.runUpdate(ctx);
    case 'docs': {
      const { runDocs } = await import('./routes/docs');
      return await runDocs(ctx);
    }
    case 'version':
      return await routes.runVersion();
    case 'help':
      return await routes.runHelp(ctx);
    case 'chat':
      return commandExit('chat', await routes.runChat(ctx));
    case 'setup':
      return await routes.runSetup(ctx);
    case 'workflow': {
      // `list` reads definitions only, so it builds no workflow host.
      if (subcommand === 'list') return await workflowRoutes.runWorkflowList(ctx);
      if (subcommand === 'dry-run') {
        const { runWorkflowDryRun } = await import('./routes/workflow-run');
        return await runWorkflowDryRun(await workflowRoutes.loadWorkflowCommands(ctx));
      }
      // A notice is for the calling node's store, which in a dry run is not the install's.
      if (subcommand === 'notice') return await workflowRoutes.runWorkflowNotice(ctx);
      const route = await workflowRoutes.prepareWorkflowRoute(ctx);
      switch (subcommand) {
        case 'status':
          return await workflowRoutes.runWorkflowStatus(route);
        case 'get':
          return await workflowRoutes.runWorkflowGetEvents(route);
        case 'artifacts':
          return await workflowRoutes.runWorkflowArtifacts(route);
        case 'logs':
          return await workflowRoutes.runWorkflowLogs(route);
        case 'wait':
          return commandExit('workflow wait', await workflowRoutes.runWorkflowWait(route));
        case 'runs':
          return await workflowRoutes.runWorkflowRuns(route);
        case 'attention':
          return commandExit(
            'workflow attention',
            await workflowRoutes.runWorkflowAttention(route)
          );
        case 'event':
          return await workflowRoutes.runWorkflowEvent(route);
        case 'items':
          return await workflowRoutes.runWorkflowItems(route);
        case 'result':
          return await workflowRoutes.runWorkflowResult(route);
        default:
          return unservedCommand(route);
      }
    }
    case 'project':
      return await routes.runProject(ctx);
    case 'user':
      return await routes.runUser(ctx);
    case 'isolation':
      return await routes.runIsolation(ctx);
    case 'validate':
      return await routes.runValidate(ctx);
    case 'serve':
      return await routes.runServe(ctx);
    case 'doctor':
      return await routes.runDoctor(ctx);
    case 'auth':
      return await routes.runAuth();
    case 'ai':
      return await routes.runAi(ctx);
    case 'telemetry':
      return await routes.runTelemetry(ctx);
    case 'skill':
      return await routes.runSkill(ctx);
    default:
      return unservedCommand(ctx);
  }
}

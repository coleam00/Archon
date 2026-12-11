/**
 * The CLI after process boot: parse argv, apply the output policy, gate the
 * project, route to a command and map its outcome to an exit code. `cli.ts`
 * owns the boot (env loading, the pipe-safe console, the drained exit) and
 * calls `runCli` with the env it loaded; a test calls it the same way.
 */
import { writeJsonLine } from './utils/stdout';
import { rejectRunFlagsOutsideRun } from './dispatch-guards';
import { resolveCliExitCode } from './utils/workflow-exit-code';
import { trackerExit } from './utils/tracker-exit';
import type { WorkflowRunConfigInput } from '@archon/workflows/schemas/run-config';
import { parseArgs } from 'util';
import { cliArgOptions, cliArgOptionsServing } from './args';
import { cliStartStore, shouldReportCliStart } from './utils/cli-start-telemetry';
import { leavesHomeUntouched } from './utils/home-untouched';
import { resolve } from 'path';
import { existsSync } from 'fs';
import { type CliRouteContext, fail, getLog, printUsageFor } from './routes/context';
import {
  closeDb,
  markDatabaseRouteLoaded,
  registerProviders,
  usesDatabaseStore,
} from './routes/route-loader';
import * as routes from './routes/commands';
import * as workflowRoutes from './routes/workflow';
// Types only: the served table loads core, so it is imported when an invocation needs it.
import type { CliOperations } from './routes/operator-operations';
import { runWorkflowRun } from './routes/workflow-run';
import {
  setLogDestination,
  setLogLevel,
  getLogLevel,
  checkForUpdate,
  takeCachedUpdateNotice,
  BUNDLED_IS_BINARY,
  BUNDLED_VERSION,
  shutdownTelemetry,
  captureArchonStarted,
  isVerboseBoot,
  refreshCompiledInstallManifest,
} from '@archon/paths';
import { canonicalPath } from '@archon/paths/canonical-path';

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
  operations?: CliOperations
): Promise<number> {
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
  if (isVersionRequest(args)) return await runVersionRequest();

  const parsed = await parseCliArgs(args, operations);
  if (typeof parsed === 'number') return parsed;
  return await runParsedCommand(parsed, args, env, operations);
}

/** Bare `archon`: show the help index and exit successfully. */
async function printIndexHelp(): Promise<number> {
  refreshCompiledInstallManifest(BUNDLED_IS_BINARY, process.execPath, BUNDLED_VERSION);
  await printUsageFor();
  await shutdownTelemetry();
  return 0;
}

async function runVersionRequest(): Promise<number> {
  try {
    refreshCompiledInstallManifest(BUNDLED_IS_BINARY, process.execPath, BUNDLED_VERSION);
    const { versionCommand } = await import('./commands/version');
    await versionCommand();
    return 0;
  } finally {
    await shutdownTelemetry();
    await closeDb();
  }
}

/** Parses global options, or reports the rejection and returns its exit code. */
/** A compiled binary records its install, except for a command that leaves the home untouched. */
function refreshInstallManifest(args: readonly string[]): void {
  if (!leavesHomeUntouched(args))
    refreshCompiledInstallManifest(BUNDLED_IS_BINARY, process.execPath, BUNDLED_VERSION);
}

/**
 * The operations this invocation serves. The operator table loads core, which CLI startup
 * must not (`check:cli-import-boundary`), so it is imported only when an invocation can
 * select an operation or uses a flag only an operation declares.
 */
async function servedOperations(given: CliOperations | undefined): Promise<CliOperations> {
  return given ?? (await import('./routes/operator-operations')).operatorCliOperations;
}

/**
 * The operation `ctx` selects, if any. An operation's command is two words, so an invocation
 * with fewer selects none and loads nothing.
 */
async function selectedOperation(
  given: CliOperations | undefined,
  { command, subcommand, values }: CliRouteContext
): Promise<{ operations: CliOperations; name: string } | undefined> {
  if (command === undefined || subcommand === undefined) return undefined;
  const operations = await servedOperations(given);
  const { operationOf } = await import('./routes/operator-operations');
  const name = operationOf(operations.table, command, subcommand, values);
  return name === undefined ? undefined : { operations, name };
}

function parseStrict(args: string[], options: typeof cliArgOptions): ParsedCliArgs {
  return parseArgs({
    args,
    options,
    allowPositionals: true,
    // Strict mode rejects unknown flags so a mistyped option (e.g. `--dry-run`)
    // errors here instead of being silently dropped before command validation.
    strict: true,
  });
}

async function parseCliArgs(
  args: string[],
  operations: CliOperations | undefined
): Promise<ParsedCliArgs | 1> {
  try {
    try {
      return parseStrict(args, cliArgOptions);
    } catch {
      // The commands' options do not cover the argv. An operation's input flags are declared
      // on its entry, so they are added, with the table, only now; a flag neither declares
      // is refused by this second parse.
      return parseStrict(args, cliArgOptionsServing((await servedOperations(operations)).table));
    }
  } catch (error) {
    const err = error as Error;
    // parseArgs rejected before values.json was bound, so derive the flag
    // from raw argv to honor the --json stdout contract.
    const json = args.includes('--json');
    if (json) setLogLevel('silent');
    refreshInstallManifest(args);
    await fail(json, `Error parsing arguments: ${err.message}`);
    if (!json) await printUsageFor();
    await shutdownTelemetry();
    return 1;
  }
}

/**
 * Commands default to warn: info records are engine internals that bury the
 * command's own output, even on stderr. `serve` is the exception: its logs are
 * its output, so they stay at info on stdout, as when the server runs directly.
 * Lazy loggers pick up this level at first creation.
 */
function applyOutputPolicy(
  values: Record<string, unknown>,
  command: string | undefined,
  subcommand: string | undefined
): void {
  const isServe = command === 'serve';
  if (isServe) setLogDestination('stdout');
  const suppressByDefault = !isServe && !values.verbose && !isVerboseBoot();
  const rawTranscriptCommand = command === 'workflow' && subcommand === 'logs';
  if (values.json || rawTranscriptCommand) {
    setLogLevel('silent');
  } else if (values.quiet || suppressByDefault) {
    // Only ever quieter: an explicit LOG_LEVEL of error, fatal, or silent stays.
    if (['trace', 'debug', 'info'].includes(getLogLevel())) setLogLevel('warn');
  } else if (values.verbose) {
    setLogLevel('debug');
  }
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
  operations: CliOperations | undefined
): Promise<number> {
  const command = positionals[0];
  const subcommand = positionals[1];
  const json = values.json as boolean | undefined;
  const registers =
    (command === 'workflow' && subcommand === 'run') ||
    (command === 'project' && subcommand === 'add');
  if (values['base-branch'] !== undefined && !registers) {
    await fail(
      values.json === true,
      '--base-branch is only supported by workflow run and project add for initial project registration.'
    );
    await shutdownTelemetry();
    return 1;
  }
  // Apply output policy before install discovery: its best-effort debug logs
  // must never prefix a machine-readable response.
  applyOutputPolicy(values, command, subcommand);
  refreshInstallManifest(args);

  // Handle help flag — route through the scoped renderer using the already-
  // parsed positionals so `archon <command> [--subcommand] --help` shows only
  // the matching slice instead of the full index.
  if (values.help) {
    await printUsageFor(positionals);
    await shutdownTelemetry();
    return 0;
  }

  const showUpdateNotice = shouldShowUpdateNotice(BUNDLED_IS_BINARY, values, command, subcommand);
  if (showUpdateNotice) void checkForUpdate(BUNDLED_VERSION);

  const cwdValue = values.cwd;
  const cwd = resolve(typeof cwdValue === 'string' ? cwdValue : process.cwd());
  try {
    return await dispatchCommand(operations, {
      values,
      positionals,
      command,
      subcommand,
      cwd,
      effectiveCwd: cwd,
      json,
      detachedRunConfig: undefined,
      inheritedEnv,
      forgeTrustedEnv,
    });
  } catch (error) {
    return await reportCommandError(error as Error, json);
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

async function reportCommandError(err: Error, json: boolean | undefined): Promise<number> {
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

/** A file-store install must be configured validly before any workflow or trigger command runs. */
async function assertFileStoreIfNeeded({
  command,
  subcommand,
  positionals,
}: CliRouteContext): Promise<void> {
  // `workflow wake schedule` installs an OS timer and never opens the store or a provider.
  const wakeSchedule =
    command === 'workflow' && subcommand === 'wake' && positionals[2] === 'schedule';
  if (
    (command === 'workflow' || command === 'trigger') &&
    !wakeSchedule &&
    !(await usesDatabaseStore())
  ) {
    // Provider concurrency caps are validated against registered providers.
    await registerProviders();
    const { assertFileStoreConfiguration } = await import('@archon/core/config/store-selection');
    await assertFileStoreConfiguration();
  }
}

async function decodeDetachedRunConfig({
  command,
  subcommand,
  values,
}: CliRouteContext): Promise<WorkflowRunConfigInput | undefined> {
  const detachedRunConfigPayload = values['internal-detached-run-config'];
  if (
    command === 'workflow' &&
    subcommand === 'run' &&
    typeof detachedRunConfigPayload === 'string'
  ) {
    const { decodeWorkflowRunConfigHandoff } = await import(
      '@archon/core/config/run-config-handoff'
    );
    return decodeWorkflowRunConfigHandoff(detachedRunConfigPayload);
  }
  return undefined;
}

/** Routes the commands that run before the project gate, then gates and routes the rest. */
async function dispatchCommand(
  operations: CliOperations | undefined,
  base: CliRouteContext
): Promise<number> {
  const { command, subcommand, values } = base;
  const flagOutsideRun = rejectRunFlagsOutsideRun(command, subcommand, values);
  if (flagOutsideRun) return await fail(base.json, flagOutsideRun);
  await assertFileStoreIfNeeded(base);
  const ctx = { ...base, detachedRunConfig: await decodeDetachedRunConfig(base) };

  if (command === 'forge') return await routes.runForge(ctx);
  if (command === 'script') return await routes.runScript(ctx);
  if (command === 'workflow' && (subcommand === 'wake' || subcommand === 'signal')) {
    const { runWorkflowContinuation } = await import('./routes/workflow-continuation');
    return await runWorkflowContinuation(ctx, subcommand);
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

  const effectiveCwd = await resolveEffectiveCwd(ctx, operations);
  if (typeof effectiveCwd === 'number') return effectiveCwd;
  return await dispatchGatedCommand(operations, { ...ctx, effectiveCwd });
}

// Commands that don't require git repo validation
const NO_GIT_COMMANDS = [
  'state',
  'metrics',
  // The home report covers the whole install and never reads the working project.
  'home',
  'tracker',
  'trigger',
  'hold',
  // The update acts on the checkout this CLI runs from, never the working directory.
  'update',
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
const ITEM_OF_SUBCOMMANDS = ['runs', 'link', 'merged', 'landing', 'change', 'title', 'priority'];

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

async function requiresGitRepo(
  ctx: CliRouteContext,
  operations: CliOperations | undefined
): Promise<boolean> {
  const { command, subcommand, values } = ctx;
  // `workflow attention` resolves its own scope: `--all`, `--project`, or the working
  // directory's project, which need not be registered or a git repository. `workflow
  // notice` acts on the run its environment names, wherever the node runs, and so does
  // an `--item-of` read or write or a `result --project-of` read, which `archon:script`
  // makes from any directory.
  if (NO_GIT_COMMANDS.includes(command ?? '')) return false;
  // An operator operation's scope is its input, never the working project.
  if ((await selectedOperation(operations, ctx)) !== undefined) return false;
  if (command !== 'workflow') return true;
  if (subcommand === 'attention' || subcommand === 'notice') return false;
  // Run-file retention and the orphan listing cover the whole install and never read the
  // working project.
  if (subcommand === 'cleanup' && (values.retention === true || values.orphans === true))
    return false;
  if (subcommand === 'result' && values['project-of'] !== undefined) return false;
  return !(values['item-of'] !== undefined && ITEM_OF_SUBCOMMANDS.includes(subcommand ?? ''));
}

/** The project gate: the directory a command acts on, or the exit code of its refusal. */
async function resolveEffectiveCwd(
  ctx: CliRouteContext,
  operations: CliOperations | undefined
): Promise<string | number> {
  const { command, subcommand, values, cwd, json } = ctx;
  if (!(await requiresGitRepo(ctx, operations))) return cwd;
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
  const isRun = command === 'workflow' && subcommand === 'run';
  if (isRun && values.folder) return realCwd;
  if (isRun && values['dry-run']) {
    const { resolveDiscoveryCwd } = await import('./utils/project-cwd');
    return await resolveDiscoveryCwd(realCwd);
  }
  return await resolveRegisteredCwd(ctx, realCwd);
}

async function resolveRegisteredCwd(
  ctx: CliRouteContext,
  realCwd: string
): Promise<string | number> {
  const databaseLookup = await usesDatabaseStore();
  try {
    if (databaseLookup) markDatabaseRouteLoaded();
    const { createCliWorkflowHost } = await import('./utils/workflow-host');
    const { resolveCodebaseForPath } = await import(
      '@archon/core/services/codebase-checkout-resolver'
    );
    const host = await createCliWorkflowHost();
    const { codebase, repoRoot } = await resolveCodebaseForPath(realCwd, host.records.codebases);
    if (!repoRoot && codebase?.kind !== 'folder') {
      if (isByIdRead(ctx)) return await refuseShortRunId(ctx);
      return await fail(
        ctx.json,
        'Error: Not in a git repository.\n' +
          'Register this folder as a project: run with --folder, or use /register-project in chat.'
      );
    }
    return codebase?.kind === 'folder' ? codebase.default_cwd : (repoRoot ?? realCwd);
  } catch (error) {
    return await fallBackToRepoRoot(ctx, realCwd, error as Error);
  }
}

/** A short prefix read where the gate finds no project to resolve it in. */
async function refuseShortRunId(ctx: CliRouteContext): Promise<number> {
  const { shortRunIdNeedsProject } = await import('./commands/workflow-shared');
  return await fail(ctx.json, `Error: ${shortRunIdNeedsProject(ctx.positionals[2] ?? '')}`);
}

/** Workflow discovery still works in an unverifiable checkout when its git root is known. */
async function fallBackToRepoRoot(
  { command, subcommand, json }: CliRouteContext,
  realCwd: string,
  error: Error
): Promise<string | number> {
  if (command === 'validate' || (command === 'workflow' && subcommand === 'list')) {
    const { findRepoRoot } = await import('@archon/git');
    const repoRoot = await findRepoRoot(realCwd);
    if (repoRoot) return repoRoot;
  }
  return await fail(json, `Error: Could not verify project registration: ${error.message}`);
}

async function dispatchGatedCommand(
  operations: CliOperations | undefined,
  ctx: CliRouteContext
): Promise<number> {
  const { command, subcommand } = ctx;
  // Every operator operation is routed from its entry's CLI address, ahead of the commands,
  // over the workflow host its deps are built from.
  const selected = await selectedOperation(operations, ctx);
  if (selected !== undefined) {
    const route = await workflowRoutes.prepareWorkflowRoute(ctx);
    if (typeof route === 'number') return route;
    const { runOperation } = await import('./routes/operator-operations');
    return await runOperation(route, selected.operations, selected.name);
  }
  switch (command) {
    case 'state':
      return await routes.runState(ctx);
    case 'metrics':
      return await routes.runMetrics(ctx);
    case 'home':
      return await routes.runHome(ctx);
    case 'tracker':
      return await routes.runTracker(ctx);
    case 'trigger':
      return await routes.runTrigger(ctx);
    case 'hold':
      return await routes.runHold(ctx);
    case 'update':
      return await routes.runUpdate(ctx);
    case 'version':
      return await routes.runVersion();
    case 'help':
      return await routes.runHelp(ctx);
    case 'chat':
      return await routes.runChat(ctx);
    case 'setup':
      return await routes.runSetup(ctx);
    case 'workflow': {
      // `list` reads definitions only, so it builds no workflow host.
      if (subcommand === 'list') return await workflowRoutes.runWorkflowList(ctx);
      const route = await workflowRoutes.prepareWorkflowRoute(ctx);
      if (typeof route === 'number') return route;
      switch (subcommand) {
        case 'run':
          return await runWorkflowRun(route);
        case 'status':
          return await workflowRoutes.runWorkflowStatus(route);
        case 'get':
          return await workflowRoutes.runWorkflowGet(route);
        case 'artifacts':
          return await workflowRoutes.runWorkflowArtifacts(route);
        case 'logs':
          return await workflowRoutes.runWorkflowLogs(route);
        case 'wait':
          return await workflowRoutes.runWorkflowWait(route);
        case 'runs':
          return await workflowRoutes.runWorkflowRuns(route);
        case 'resume':
          return await workflowRoutes.runWorkflowResume(route);
        case 'pause':
          return await workflowRoutes.runWorkflowPause(route);
        case 'abandon':
          return await workflowRoutes.runWorkflowAbandon(route);
        case 'end-turn':
          return await workflowRoutes.runWorkflowEndTurn(route);
        case 'cancel':
          return await workflowRoutes.runWorkflowCancel(route);
        case 'approve':
          return await workflowRoutes.runWorkflowApprove(route);
        case 'reject':
          return await workflowRoutes.runWorkflowReject(route);
        case 'respond':
          return await workflowRoutes.runWorkflowRespond(route);
        case 'answer':
          return await workflowRoutes.runWorkflowAnswer(route);
        case 'attention':
          return await workflowRoutes.runWorkflowAttention(route);
        case 'cleanup':
          return await workflowRoutes.runWorkflowCleanup(route);
        case 'reset-sessions':
          return await workflowRoutes.runWorkflowResetSessions(route);
        case 'event':
          return await workflowRoutes.runWorkflowEvent(route);
        case 'notice':
          return await workflowRoutes.runWorkflowNotice(route);
        case 'rule':
          return await workflowRoutes.runWorkflowRule(route);
        case 'end':
          return await workflowRoutes.runWorkflowEnd(route);
        case 'items':
          return await workflowRoutes.runWorkflowItems(route);
        case 'result':
          return await workflowRoutes.runWorkflowResult(route);
        case 'merged':
          return await workflowRoutes.runWorkflowMerged(route);
        case 'landing':
          return await workflowRoutes.runWorkflowLanding(route);
        case 'change':
          return await workflowRoutes.runWorkflowChange(route);
        case 'title':
          return await workflowRoutes.runWorkflowTitle(route);
        case 'priority':
          return await workflowRoutes.runWorkflowPriority(route);
        case 'link':
          return await workflowRoutes.runWorkflowLink(route);
        default:
          return await workflowRoutes.runUnknownWorkflowSubcommand(route);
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
    case 'complete':
      return await routes.runComplete(ctx);
    case 'serve':
      return await routes.runServe(ctx);
    case 'doctor':
      return await routes.runDoctor();
    case 'auth':
      return await routes.runAuth(ctx);
    case 'ai':
      return await routes.runAi(ctx);
    case 'telemetry':
      return await routes.runTelemetry(ctx);
    case 'skill':
      return await routes.runSkill(ctx);
    default:
      return await routes.runUnknownCommand(ctx);
  }
}

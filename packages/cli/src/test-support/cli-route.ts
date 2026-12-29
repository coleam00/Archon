import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { clearConfigCache } from '@archon/core/config/config-loader';
import { publishArchonCliCommand } from '@archon/paths/cli-command';
import { cliArgOptions } from '../args';
import { runAi, runPack, runTrigger, runValidate } from '../routes/commands';
import type { CliRouteContext } from '../routes/context';
import {
  prepareWorkflowRoute,
  runWorkflowAttention,
  runWorkflowGet,
  runWorkflowResult,
  runWorkflowRuns,
  runWorkflowWait,
  runUnknownWorkflowSubcommand,
  type WorkflowRoute,
} from '../routes/workflow';
import { operationOf, operatorCliOperations, runOperation } from '../routes/operator-operations';
import { runWorkflowContinuation } from '../routes/workflow-continuation';
import { type CommandOutput, captureCommand, captureStreams } from './command';
import { OPERATOR_CALLER } from '../utils/cli-caller';

/** One CLI route, as the CLI's dispatch calls it with a parsed invocation. */
export type CliRoute = (ctx: CliRouteContext) => Promise<number>;

/**
 * A gated `workflow` subcommand's route: the shared preparation, then, as the CLI's dispatch
 * does, the operator operation its flags select, else the subcommand.
 */
export function workflowRoute(run: (route: WorkflowRoute) => Promise<number>): CliRoute {
  return async ctx => {
    const route = await prepareWorkflowRoute(ctx);
    const operations = operatorCliOperations;
    const operation = operationOf(operations.declarations, route.positionals, route.values);
    return operation === undefined
      ? await run(route)
      : await runOperation(route, operations, operation);
  };
}

/** The routes the in-process specs call, by the command each serves. */
export const route = {
  trigger: runTrigger,
  pack: runPack,
  validate: runValidate,
  ai: runAi,
  // `workflow run` is the runStart operation; dispatch always selects it.
  run: workflowRoute(runUnknownWorkflowSubcommand),
  runs: workflowRoute(runWorkflowRuns),
  get: workflowRoute(runWorkflowGet),
  wait: workflowRoute(runWorkflowWait),
  result: workflowRoute(runWorkflowResult),
  attention: workflowRoute(runWorkflowAttention),
  // Dispatch selects the answer and withdraw operations from the table before the
  // subcommand runs.
  answer: workflowRoute(runUnknownWorkflowSubcommand),
  withdraw: workflowRoute(runUnknownWorkflowSubcommand),
  // `workflow resume` is an operation only. The owner it starts is a process of its own.
  resume: workflowRoute(runUnknownWorkflowSubcommand),
  // `workflow restart` is an operation only.
  restart: workflowRoute(runUnknownWorkflowSubcommand),
  // `trigger retry` is an operation only; dispatch always selects it.
  retry: workflowRoute(runUnknownWorkflowSubcommand),
  // `capacity list` and `capacity set` are operations only.
  capacity: workflowRoute(runUnknownWorkflowSubcommand),
  // `workflow config` is an operation only.
  config: workflowRoute(runUnknownWorkflowSubcommand),
  // `link record`, `link withdraw` and `landing record` are operations only.
  link: workflowRoute(runUnknownWorkflowSubcommand),
  landing: workflowRoute(runUnknownWorkflowSubcommand),
  // `hold set` and `hold withdraw` are operations only.
  hold: workflowRoute(runUnknownWorkflowSubcommand),
  // `item end` and `isolation cleanup` are operations only.
  item: workflowRoute(runUnknownWorkflowSubcommand),
  isolation: workflowRoute(runUnknownWorkflowSubcommand),
  wake: (ctx: CliRouteContext) => runWorkflowContinuation(ctx),
} satisfies Record<string, CliRoute>;

// The CLI publishes the command a workflow's scripts call it back with when it starts. Here it
// names this checkout's CLI, never an `archon` on PATH.
const cliCommand: NodeJS.ProcessEnv = { PATH: process.env.PATH };
publishArchonCliCommand(cliCommand);

/**
 * The context the CLI's dispatch gives a route for `args`, run from `cwd` or the `--cwd` it
 * names. The project gate's answer is that directory, so it must be the repository root a
 * spawned CLI would resolve.
 */
export function routeContext(cwd: string, args: string[]): CliRouteContext {
  const { values, positionals } = parseArgs({
    args,
    options: cliArgOptions,
    allowPositionals: true,
    strict: true,
  });
  const directory = typeof values.cwd === 'string' ? resolve(values.cwd) : cwd;
  return {
    values,
    positionals,
    command: positionals[0],
    subcommand: positionals[1],
    cwd: directory,
    effectiveCwd: directory,
    json: values.json === true ? true : undefined,
    inheritedEnv: process.env,
    forgeTrustedEnv: process.env,
    caller: OPERATOR_CALLER,
  };
}

/**
 * Run `args` through `route` in this process, parsed with the CLI's own options, against the
 * home and caller environment in `env`, with the context `routeContext` builds; its directory
 * is the process's working directory for the call. The CLI's dispatch picks the route from
 * the command; the test names it. Process startup, env files, the error-to-exit-code mapping
 * and the exit drain are not run: a test of those spawns the CLI. A thrown error exits 1 with
 * its message on stderr.
 */
export async function runRoute(
  env: NodeJS.ProcessEnv,
  cwd: string,
  route: CliRoute,
  args: string[]
): Promise<CommandOutput> {
  const ctx = routeContext(cwd, args);
  // A CLI process reads the home's config once; each command here is a process of its own.
  clearConfigCache();
  let exitCode = 0;
  // A spawned CLI starts in that directory, and some commands read the process's own.
  const previous = process.cwd();
  process.chdir(ctx.cwd);
  const { value, stdout, stderr } = await captureStreams(() =>
    captureCommand({ ARCHON_CLI_COMMAND: cliCommand.ARCHON_CLI_COMMAND, ...env }, async () => {
      exitCode = await route(ctx);
    })
  ).finally(() => process.chdir(previous));
  return {
    exitCode: value.status || exitCode,
    stdout: stdout + value.stdout,
    stderr: stderr + value.stderr,
  };
}

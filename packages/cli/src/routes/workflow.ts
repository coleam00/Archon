/**
 * Routes for `archon workflow <subcommand>`: one function per subcommand, each
 * mapping parsed argv onto the workflow command module.
 */
import type { Codebase } from '@archon/core/schemas/codebase';
import { wholeNumber } from '../utils/command-flags';
import type { CliCommandHost } from '../utils/command-host';
import { type CliRouteContext, fail } from './context';
import { operatorCliOperations, runOperation } from './operator-operations';
import { loadRoute, usesDatabaseStore } from './route-loader';
import type { CliExit, CommandExit, PlainExit } from '../utils/exit-codes';
import { writeStderr } from '../utils/stdout';
import { WrongUse } from '../utils/wrong-use';

export type WorkflowCommands = typeof import('../commands/workflow');

/** A gated workflow invocation with its command module loaded. */
export type WorkflowCommandRoute = CliRouteContext & { commands: WorkflowCommands };

/** A gated workflow invocation with its command module loaded and its command host built. */
export type WorkflowRoute = WorkflowCommandRoute & { host: CliCommandHost };

/** `workflow test`: fixture testing reads workflow files only, so it runs before the gate. */
export async function runWorkflowTest({
  positionals,
  cwd,
  json,
}: CliRouteContext): Promise<PlainExit> {
  const target = positionals[2];
  const { workflowTestCommand } = await loadRoute(() => import('../commands/workflow-list'));
  return await workflowTestCommand(cwd, target, { json });
}

/** `workflow types`: generation reads workflow files only, so it runs before the gate. */
export async function runWorkflowTypes({
  positionals,
  values,
  cwd,
  json,
}: CliRouteContext): Promise<PlainExit> {
  const target = positionals[2];
  if (target === undefined) throw new WrongUse();
  const { workflowTypesCommand } = await loadRoute(() => import('../commands/workflow-types'));
  return await workflowTypesCommand(cwd, target, {
    json,
    check: values.check as boolean | undefined,
    out: values.out as string | undefined,
  });
}

/**
 * The loading every gated workflow subcommand and operator operation shares. Its words and
 * flags were checked before dispatch (`rejectFlags`).
 */
export async function loadWorkflowCommands(ctx: CliRouteContext): Promise<WorkflowCommandRoute> {
  const commands = await loadRoute(() => import('../commands/workflow'), {
    database: await usesDatabaseStore(),
  });
  return { ...ctx, commands };
}

/** A query or recording workflow subcommand: its commands, and the host it reads through. */
export async function prepareWorkflowRoute(ctx: CliRouteContext): Promise<WorkflowRoute> {
  const route = await loadWorkflowCommands(ctx);
  const { createCliCommandHost } = await import('../utils/command-host');
  return { ...route, host: await createCliCommandHost() };
}

/**
 * The registered project `cwd` is in, whose list is what a start can run. Undefined outside one,
 * and, said on stderr, when the registrations cannot be read: the checkout is then listed as it is.
 */
async function projectToList(cwd: string): Promise<Codebase | undefined> {
  try {
    const { createCliCommandHost } = await import('../utils/command-host');
    const { registeredProjectForPath } = await import(
      '@archon/core/services/codebase-checkout-resolver'
    );
    const { records } = await createCliCommandHost();
    return (await registeredProjectForPath(cwd, records.codebases)) ?? undefined;
  } catch (error) {
    await writeStderr(
      `The registered projects could not be read, so this lists the workflows in ${cwd} as they are, not what a start can run: ${(error as Error).message}\n`
    );
    return undefined;
  }
}

export async function runWorkflowList(ctx: CliRouteContext): Promise<PlainExit> {
  const { positionals, values, json, effectiveCwd } = ctx;
  const list = await loadRoute(() => import('../commands/workflow-list'));
  const project = await projectToList(effectiveCwd);
  await list.workflowListCommand(effectiveCwd, {
    json,
    name: positionals[2],
    full: values.full as boolean | undefined,
    project,
  });
  return 0;
}

export async function runWorkflowStatus(route: WorkflowRoute): Promise<PlainExit> {
  const { values, json, effectiveCwd } = route;
  await route.commands.workflowStatusCommand(route.host, effectiveCwd, {
    json,
    verbose: values.verbose as boolean | undefined,
    all: values.all as boolean | undefined,
    lost: values.lost as boolean | undefined,
  });
  return 0;
}

/** `workflow get --events`; every other `workflow get` is an operator operation. */
export async function runWorkflowGetEvents(route: WorkflowRoute): Promise<CliExit> {
  const { positionals, values, json, effectiveCwd } = route;
  const runId = positionals[2];
  if (!runId) throw new WrongUse();
  if (json && values.throughput === true)
    throw new WrongUse('--events --json prints the event rows alone: leave out --throughput.');
  // The rows are JSON; as text the flag adds nothing, and an id of no run is the operation's.
  if (json && (await route.commands.writeRunEvents(route.host, runId, effectiveCwd))) return 0;
  return await runOperation(route, operatorCliOperations, 'runGet');
}

export async function runWorkflowArtifacts(route: WorkflowRoute): Promise<PlainExit> {
  const { workflowArtifactsCommand } = await import('../commands/workflow-artifacts');
  return await workflowArtifactsCommand(route.host, route.positionals.slice(2), {
    json: route.json,
    cwd: route.effectiveCwd,
  });
}

export async function runWorkflowLogs(route: WorkflowRoute): Promise<PlainExit> {
  const { positionals, values, effectiveCwd } = route;
  const logsRunId = positionals[2];
  if (!logsRunId) throw new WrongUse();
  const logsFormat = (values.format as string | undefined) ?? 'jsonl';
  if (logsFormat !== 'jsonl' && logsFormat !== 'text') {
    return await fail(false, `Error: --format must be 'jsonl' or 'text', got '${logsFormat}'.`);
  }
  return await route.commands.workflowLogsCommand(
    route.host,
    logsRunId,
    Boolean(values.follow),
    effectiveCwd,
    logsFormat
  );
}

/** The target of `wait`: one run id, or `--item <key>`. */
function waitTarget({ positionals, values }: WorkflowRoute): { runId: string } | { item: string } {
  const runId = positionals[2];
  const item = values.item as string | undefined;
  if (item === undefined) {
    if (runId === undefined) throw new WrongUse();
    return { runId };
  }
  if (runId !== undefined) throw new WrongUse('Pass a run id or --item <key>, not both.');
  return { item };
}

export async function runWorkflowWait(route: WorkflowRoute): Promise<CommandExit<'workflow wait'>> {
  const { values, json, effectiveCwd } = route;
  const target = waitTarget(route);
  const rawTimeout = values.timeout as string | undefined;
  let timeoutSeconds: number | undefined;
  if (rawTimeout !== undefined) {
    timeoutSeconds = Number(rawTimeout);
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
      return await fail(
        json,
        `Error: --timeout must be a positive number of seconds, got '${rawTimeout}'.`
      );
    }
  }
  // The wait's own exit code (3 for a deadline) has to reach the shell.
  if ('item' in target)
    return await route.commands.workflowWaitItemCommand(route.host, target.item, effectiveCwd, {
      json,
      timeoutSeconds,
    });
  return await route.commands.workflowWaitCommand(
    route.host,
    target.runId,
    json,
    effectiveCwd,
    timeoutSeconds
  );
}

/** `workflow runs --item` and `--item-of`; every other `workflow runs` is an operator operation. */
export async function runWorkflowRuns(route: WorkflowRoute): Promise<PlainExit> {
  const { values, json, effectiveCwd } = route;
  const itemOf = values['item-of'] as string | undefined;
  return await route.commands.workflowRunsCommand(route.host, effectiveCwd, {
    json,
    ...(itemOf === undefined ? { item: values.item as string } : { itemOf }),
  });
}

export async function runWorkflowAttention(
  route: WorkflowRoute
): Promise<CommandExit<'workflow attention'>> {
  const { positionals, values, json, effectiveCwd } = route;
  return await route.commands.workflowAttentionCommand(route.host, effectiveCwd, positionals[2], {
    json,
    project: values.project as string | undefined,
    all: values.all as boolean | undefined,
    labels: (values.label as string[] | undefined) ?? [],
    sort: values.sort as string | undefined,
    countBy: values['count-by'] as string | undefined,
    since: values.since as string | undefined,
    watch: values.watch as boolean | undefined,
    protocol: values.protocol as boolean | undefined,
    notices: values.notices as boolean | undefined,
    after: values.after as string | undefined,
  });
}

export async function runWorkflowNotice(ctx: CliRouteContext): Promise<PlainExit> {
  const { positionals, values, json, commands } = await loadWorkflowCommands(ctx);
  const text = positionals[2];
  if (text === undefined) throw new WrongUse();
  const { createNodeCommandHost } = await import('../utils/command-host');
  return await commands.workflowNoticeCommand(
    await createNodeCommandHost(process.env),
    text,
    (values.label as string[] | undefined) ?? [],
    json
  );
}

export async function runWorkflowItems(route: WorkflowRoute): Promise<PlainExit> {
  const { values, json, commands, effectiveCwd } = route;
  const rawLimit = values.limit as string | undefined;
  const limit = rawLimit === undefined ? undefined : wholeNumber('--limit <n>', rawLimit);
  const since = values.since as string | undefined;
  const until = values.until as string | undefined;
  const after = values.after as string | undefined;
  return await commands.workflowItemsCommand(
    route.host,
    effectiveCwd,
    {
      ...(since === undefined ? {} : { since }),
      ...(until === undefined ? {} : { until }),
      ...(after === undefined ? {} : { after }),
      ...(limit === undefined ? {} : { limit }),
    },
    json
  );
}

export async function runWorkflowResult(route: WorkflowRoute): Promise<PlainExit> {
  const { positionals, values, json, commands } = route;
  const runId = positionals[2];
  const projectOf = values['project-of'] as string | undefined;
  if (runId === undefined || projectOf === undefined) throw new WrongUse();
  return await commands.workflowResultCommand(route.host, runId, projectOf, json);
}

export async function runWorkflowEvent(route: WorkflowRoute): Promise<PlainExit> {
  const { values, effectiveCwd, commands } = route;
  const runId = values['run-id'] as string | undefined;
  const eventType = values.type as string | undefined;
  if (!runId) throw new WrongUse('--run-id is required');
  if (!eventType) throw new WrongUse('--type is required');
  if (!commands.isWorkflowEventType(eventType)) {
    const { WORKFLOW_EVENT_TYPES } = await import('@archon/workflows/store');
    return await fail(
      false,
      `Error: unknown event type: ${eventType}\nValid types: ${WORKFLOW_EVENT_TYPES.join(', ')}`
    );
  }
  const eventData = parseEventData(values.data as string | undefined);
  await commands.workflowEventEmitCommand(route.host, runId, eventType, eventData, effectiveCwd);
  return 0;
}

function parseEventData(rawData: string | undefined): Record<string, unknown> | undefined {
  if (!rawData) return undefined;
  try {
    return JSON.parse(rawData) as Record<string, unknown>;
  } catch {
    console.warn(
      `Warning: --data is not valid JSON — event will be emitted without data payload: ${rawData}`
    );
    return undefined;
  }
}

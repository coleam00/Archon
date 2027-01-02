/**
 * What is beside a stop, as every surface words it (`StopFacts`). It says what is recorded and when,
 * never that two stops have one cause.
 */
import { CLI_WORKFLOW_SURFACE, spellWorkflowCommand } from './deps';
import { RUN_LIST_LIMIT } from './run-list';
import { projectFlag } from './schemas/registered-project';
import type { CausingRun, StopFacts, StopNearby, StopsAround } from './schemas/stop-facts';
import { inspectStartCommand } from './start-commands';

const command = (text: string): string => spellWorkflowCommand(CLI_WORKFLOW_SURFACE, text);

/** The lines for the facts beside a stop `of` a project; none for an item that carries none. */
export function stopFactsLines(
  facts: StopFacts | undefined,
  of: Parameters<typeof projectFlag>[0]
): string[] {
  if (facts === undefined) return [];
  const { around, causedBy, unread } = facts;
  return [
    ...(unread.includes('causedBy') ? ['the run that caused this could not be read'] : []),
    ...(causedBy ?? []).flatMap(causingRunLines),
    ...(unread.includes('around')
      ? ['what else stopped in the project around then could not be read']
      : []),
    ...(around === null || around.total === 0 ? [] : aroundLines(around, projectFlag(of))),
  ];
}

function causingRunLines(run: CausingRun): string[] {
  const node = run.node === undefined ? '' : `, in node ${run.node}`;
  const what = run.start === null ? 'this' : `the start of ${run.start.workflow ?? 'a workflow'}`;
  const lead = run.how === 'restart' ? `${what} is a restart of` : `${what} was caused by`;
  const { inputs } = run;
  return [
    `${lead} run ${run.runId}${run.workflow === null ? '' : ` (${run.workflow})`}${node}, ${standingText(run)}`,
    ...(run.status === null ? [] : [`  ${summaryText(run.summary)}`]),
    inputs === null
      ? '  what it handed over could not be read'
      : inputs.length === 0
        ? '  it handed over no inputs'
        : `  it handed over: ${inputs.map(({ name, value }) => `${name}: ${value === '' ? '(empty)' : value}`).join(', ')}`,
  ];
}

const summaryText = (summary: string | null): string =>
  summary === null ? 'it recorded no summary' : `its summary: ${summary}`;

/** How the causing run ended, or where it stands while it goes on. */
function standingText({ status, outcome, error }: CausingRun): string {
  if (status === null) return 'whose record is gone or does not read';
  const ended =
    outcome === null ? (STANDING[status] ?? `which is ${status}`) : `which ended as '${outcome}'`;
  return error === null ? ended : `${ended}: ${error}`;
}

const STANDING: Partial<Record<NonNullable<CausingRun['status']>, string>> = {
  completed: 'which completed',
  failed: 'which failed',
  cancelled: 'which was cancelled',
};

function aroundLines({ from, to, total, stops }: StopsAround, inProject: string): string[] {
  const these = stops.length === total ? '' : `; the nearest ${String(stops.length)}`;
  const limit = Math.min(Math.max(RUN_LIST_LIMIT.default, total + 1), RUN_LIST_LIMIT.max);
  return [
    `${total === 1 ? '1 other' : `${String(total)} others`} in this project failed or ${total === 1 ? 'was' : 'were'} refused from ${from} to ${to}${these}:`,
    ...stops.map(stop => `  ${nearbyText(stop)}`),
    `all that failed or was refused then, this one included: ${command(`runs --failed --since ${from} --until ${to} ${inProject} --limit ${String(limit)}`)}`,
  ];
}

/** One that stopped: when, what it was, why, and the command that shows all of it. */
export function nearbyText(stop: StopNearby): string {
  const on = stop.item === null ? '' : ` on item ${stop.item}`;
  if (stop.kind === 'run_failed')
    return `${stop.at} run ${stop.runId}${stop.workflow === null ? '' : ` (${stop.workflow})`}${on} failed: ${stop.error ?? 'no reason recorded'}; all of it: ${command(`get ${stop.runId}`)}`;
  return `${stop.at} the start of ${stop.workflow ?? 'a workflow'}${on} was refused: ${stop.error ?? 'its refusal does not read'}; all of it: ${inspectStartCommand(stop)}`;
}

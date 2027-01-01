/**
 * The `processes_left` attention item: processes the agents of an ended run started and left
 * running, or the search for them failing. The host finds them and passes in what it read,
 * since the workflow package reads no process table; this module turns that into items and says
 * what each one needs.
 */
import { PROCESSES_LEFT_SEARCH_REF, processesLeftRef } from './attention-item-refs';
import type { ProcessesLeftQueueItem } from './attention-queue';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from './deps';
import { oneLine } from './one-line';
import { projectRefForIdentity } from './project-ref';
import type { WorkflowRun } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';

/** What a host read of the processes ended runs left. */
export interface LeftoverProcessRead {
  left: readonly {
    run: WorkflowRun;
    processes: readonly { pid: number; startedAt: string; command: string; cwd: string | null }[];
  }[];
  /** Why `left` may be out of date, and since when, where that is known. */
  failure?: { at: string | null; reason: string };
}

/** One item for each run that left processes, and one while they cannot be looked for. */
export async function processesLeftItems(
  store: Pick<IWorkflowStore, 'getProjectIdentity'>,
  { left, failure }: LeftoverProcessRead
): Promise<ProcessesLeftQueueItem[]> {
  const base = { kind: 'processes_left', priority: false, revision: 1, labels: {} } as const;
  const items: ProcessesLeftQueueItem[] = [];
  for (const { run, processes } of left)
    items.push({
      ...base,
      ref: processesLeftRef(run.id),
      project:
        run.codebase_id === null
          ? null
          : projectRefForIdentity(await store.getProjectIdentity(run.codebase_id)),
      pausedAt: run.completed_at === null ? null : new Date(run.completed_at).toISOString(),
      found: {
        state: 'processes',
        run: { runId: run.id, workflow: run.workflow_name },
        processes: processes.map(({ pid, startedAt, command, cwd }) => ({
          pid,
          startedAt,
          command,
          cwd,
        })),
      },
    });
  if (failure !== undefined)
    items.push({
      ...base,
      ref: PROCESSES_LEFT_SEARCH_REF,
      project: null,
      pausedAt: failure.at,
      found: { state: 'unreadable', reason: failure.reason },
    });
  return items;
}

/** Each process, and the command that ends them; or why they could not be looked for. */
export function processesLeftLines({ found }: ProcessesLeftQueueItem): string[] {
  if (found.state === 'unreadable')
    return [
      `Archon could not look for processes that ended runs left: ${oneLine(found.reason)}`,
      'no run is affected; this clears with the next search that succeeds',
    ];
  const { run, processes } = found;
  return [
    `run ${run.runId} (${run.workflow}) has ended, and these processes carry its id:`,
    ...processes.map(
      ({ pid, startedAt, command, cwd }) =>
        `process ${String(pid)}, started ${startedAt}: ${oneLine(command)}` +
        (cwd === null ? '' : ` (in ${cwd})`)
    ),
    'check the list before ending all of it: the id is inherited, so a window or process someone opened later from one of these is listed too',
    `end them: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'end-processes', run.runId)}`,
    'or only some: add --process <pid> for each',
    'this clears once they are gone',
  ];
}

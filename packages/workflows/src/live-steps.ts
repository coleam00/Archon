/**
 * The steps of a run whose attempt is live now, read from the run's events: a step is live
 * while the newest row that begins, ends or resets an attempt of it is its `node_started`.
 */
import { readNodeRow } from './node-record-reader';
import { NODE_ATTEMPT_EVENT_TYPES, type IWorkflowStore } from './store';

export interface LiveStep {
  /** The step's path, such as `outer.inner`. */
  step: string;
  /** The `node_started` row, which a write bound to this attempt names (`liveAttemptEventId`). */
  eventId: string;
  /** Absent for a step that runs no agent. */
  provider?: string;
  /** The attempt's id when its agent takes messages while it works; else why it takes none. */
  messages:
    | { taken: true; attemptId: string }
    | { taken: false; why: 'no_agent' | 'provider_unsupported' | 'older_archon' };
}

/** The live steps of `runId`, in the order they started. */
export async function readLiveSteps(
  store: Pick<IWorkflowStore, 'listEventsForRuns'>,
  runId: string
): Promise<LiveStep[]> {
  const rows = (await store.listEventsForRuns([runId], NODE_ATTEMPT_EVENT_TYPES)).get(runId) ?? [];
  const started = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (row.step_name === null) continue;
    started.delete(row.step_name);
    if (row.event_type === 'node_started') started.set(row.step_name, row);
  }
  return [...started].map(([step, row]) => {
    const read = readNodeRow(runId, row);
    const execution = read.readable ? read.record?.metadata : undefined;
    const provider = execution?.binding.provider;
    return {
      step,
      eventId: row.id,
      ...(provider !== undefined ? { provider } : {}),
      messages:
        execution?.binding.takesMessages === true
          ? { taken: true, attemptId: execution.attempt.id }
          : { taken: false, why: whyNone(execution?.binding) },
    };
  });
}

function whyNone(
  binding: { provider?: string; takesMessages?: boolean } | undefined
): Extract<LiveStep['messages'], { taken: false }>['why'] {
  if (binding?.takesMessages === false) return 'provider_unsupported';
  return binding !== undefined && binding.provider === undefined ? 'no_agent' : 'older_archon';
}

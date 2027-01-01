import type { StartRunArgs } from '../primitives/launch';
export type { StartRunArgs } from '../primitives/launch';
import { errorDetail, requestJson } from '../lib/http';
import { refusalOf } from '../lib/start-refusal';
import type { StartedRun, StartRead } from '../primitives/start';

/** A map worth sending: an empty one supplies nothing, so it is left out. */
function supplied<T extends object>(map: T | undefined): T | undefined {
  return map !== undefined && Object.keys(map).length > 0 ? map : undefined;
}

/**
 * Start a run through the operator table's `runStart` (`POST /api/run/start`), as chat and
 * the CLI's table command do. Resolves to the start's id and whether it is a run already
 * (`admitted`) or waits. A refusal rejects with the server's `HttpError`,
 * whose body names it (`refusal.code`).
 */
export async function startRun({
  projectId,
  workflow,
  message,
  inputs,
  model,
  adoptRunId,
}: StartRunArgs): Promise<StartedRun> {
  const { startId, status } = await requestJson('/api/run/start', 'post', {
    body: {
      workflow,
      project: projectId,
      message,
      inputs: supplied(inputs),
      model: supplied(model),
      ...(adoptRunId !== undefined && adoptRunId !== '' ? { adopt: adoptRunId } : {}),
    },
  });
  return { startId, status };
}

/** Where the start `id` stands now, through `runGet`, in the server's own words. */
export async function readStart(id: string): Promise<StartRead> {
  try {
    const read = await requestJson('/api/run/get', 'post', { body: { run: id } });
    return read.kind === 'run' ? { kind: 'run' } : { kind: 'waits', lines: read.waits };
  } catch (error) {
    // No run has the id and the start waits no more; the message says how it ended.
    if (refusalOf(error)?.code === 'unknown_run')
      return { kind: 'ended', lines: [errorDetail(error)] };
    throw error;
  }
}

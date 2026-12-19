import type { StartRunArgs } from '../primitives/launch';
export type { StartRunArgs } from '../primitives/launch';
import { requestJson } from '../lib/http';

/** A map worth sending: an empty one supplies nothing, so it is left out. */
function supplied<T extends object>(map: T | undefined): T | undefined {
  return map !== undefined && Object.keys(map).length > 0 ? map : undefined;
}

/**
 * Start a run through the operator table's `runStart` (`POST /api/run/start`), as chat and
 * the CLI's table command do. Resolves to the run its host admitted or queued, or null while
 * the start waits for its host to prepare it. A refusal rejects with the server's `HttpError`,
 * whose body names it (`refusal.code`).
 */
export async function startRun({
  projectId,
  workflow,
  message,
  inputs,
  model,
  adoptRunId,
}: StartRunArgs): Promise<string | null> {
  const started = await requestJson('/api/run/start', 'post', {
    body: {
      workflow,
      project: projectId,
      message,
      inputs: supplied(inputs),
      model: supplied(model),
      ...(adoptRunId !== undefined && adoptRunId !== '' ? { adopt: adoptRunId } : {}),
    },
  });
  return started.runId;
}

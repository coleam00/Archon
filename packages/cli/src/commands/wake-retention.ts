/**
 * Run-file retention under `archon workflow wake --watch`: its own loop beside the wake and
 * observe loops, for the reason observation has one: a pass that removes gigabytes must
 * not hold continuations. It passes at watch start and then every `CLEANUP_INTERVAL_HOURS`,
 * the cadence `archon serve` runs it at, so an install without a server still sheds ended
 * runs' files. A one-shot wake runs none.
 */
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { writeStdout } from '../utils/stdout';
import type { lastPassRecorder } from './wake-job';

interface RetentionControl {
  stopped(): boolean;
  sleep(ms: number): Promise<void>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Load what the loop runs, then start it; `done` settles once the watch stops, true when no
 * pass failed. Loading happens before the watch's other loops start, so
 * a one-shot wake never loads it. A load that fails, such as on a bad
 * CLEANUP_INTERVAL_HOURS, is reported and recorded, and fails retention alone.
 */
export async function startRetentionLoop(
  host: WorkflowHost,
  json: boolean,
  control: RetentionControl,
  record: ReturnType<typeof lastPassRecorder>
): Promise<{ done: Promise<boolean> }> {
  const report = async (error: string): Promise<void> => {
    if (json) await writeStdout(`${JSON.stringify({ ok: false, action: 'retention', error })}\n`);
    else console.error(`retention: ${error}`);
  };
  let intervalHours: number;
  let runConfiguredRetention: typeof import('@archon/core/services/cleanup/run-retention').runConfiguredRetention;
  try {
    const [interval, retention] = await Promise.all([
      import('@archon/core/services/cleanup/cleanup-interval'),
      import('@archon/core/services/cleanup/run-retention'),
    ]);
    intervalHours = interval.cleanupIntervalHours();
    runConfiguredRetention = retention.runConfiguredRetention;
  } catch (error) {
    await report(errorMessage(error));
    await record('retention', false, [errorMessage(error)]);
    return { done: Promise.resolve(false) };
  }
  const loop = async (): Promise<boolean> => {
    let ok = true;
    // The wake loop checks the engine and the job every few seconds and stops the watch,
    // which ends this loop's sleep; this loop only checks that the watch is still running.
    while (!control.stopped()) {
      const errors: string[] = [];
      try {
        const pass = await runConfiguredRetention(async () => host.deps.store);
        errors.push(...(pass?.failed ?? []).map(({ path, error }) => `${path}: ${error}`));
      } catch (error) {
        errors.push(errorMessage(error));
      }
      for (const error of errors) await report(error);
      ok = errors.length === 0 && ok;
      await record('retention', errors.length === 0, errors);
      if (control.stopped()) break;
      await control.sleep(intervalHours * 3_600_000);
    }
    return ok;
  };
  return { done: loop() };
}

/**
 * Run-file retention under `archon workflow wake --watch`: its own loop beside the wake and
 * observe loops, for the reason observation has one: a pass that removes gigabytes must
 * not hold continuations. It passes at watch start and then every `CLEANUP_INTERVAL_HOURS`,
 * the cadence `archon serve` runs it at, so an install without a server still sheds ended
 * runs' files. A one-shot wake runs none.
 */
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { writeStdout } from '../utils/stdout';
import type { WakeRetentionResult } from '@archon/core/workflows/wake-last-pass';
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
  // One report per pass: its status, its errors and, when the pass ran, what it did, so a
  // pass whose removal failed part way still shows the totals it reached.
  const announce = async (
    errors: readonly string[],
    result: WakeRetentionResult | undefined
  ): Promise<void> => {
    if (json) {
      const line = { ok: errors.length === 0, action: 'retention', errors, ...result };
      await writeStdout(`${JSON.stringify(line)}\n`);
      return;
    }
    for (const error of errors) console.error(`retention: ${error}`);
    if (result)
      console.log(
        `retention: freed ${String(result.bytes)} B from ${String(result.runs)} run(s)` +
          (result.events === undefined ? '' : `; removed ${String(result.events)} event row(s)`) +
          result.kept.map(({ runId, reason }) => `; kept ${runId} (${reason})`).join('') +
          result.unlocated.map(({ runId, reason }) => `; left ${runId} (${reason})`).join('')
      );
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
    await announce([errorMessage(error)], undefined);
    await record('retention', false, [errorMessage(error)]);
    return { done: Promise.resolve(false) };
  }
  const loop = async (): Promise<boolean> => {
    let ok = true;
    // The wake loop checks the engine and the job every few seconds and stops the watch,
    // which ends this loop's sleep; this loop only checks that the watch is still running.
    while (!control.stopped()) {
      const errors: string[] = [];
      let result: WakeRetentionResult | undefined;
      try {
        const pass = await runConfiguredRetention(async () => host.deps.store, { apply: true });
        errors.push(...(pass?.failed ?? []).map(({ path, error }) => `${path}: ${error}`));
        if (pass)
          result = {
            runs: pass.projects.reduce((sum, project) => sum + project.runs, 0),
            bytes: pass.projects.reduce((sum, project) => sum + project.bytes, 0),
            kept: pass.kept,
            unlocated: pass.unlocated,
            ...('removed' in pass.events && { events: pass.events.removed }),
          };
      } catch (error) {
        errors.push(errorMessage(error));
      }
      // The installed job discards this output and keeps the record; a watch run by hand
      // shows it here.
      // Nothing to say when retention is off and nothing failed.
      if (result || errors.length > 0) await announce(errors, result);
      ok = errors.length === 0 && ok;
      await record('retention', errors.length === 0, errors, result);
      if (control.stopped()) break;
      await control.sleep(intervalHours * 3_600_000);
    }
    return ok;
  };
  return { done: loop() };
}

/**
 * The route for `archon workflow wake`, which runs before the project gate: wake passes over
 * the whole install.
 */
import { type CliRouteContext } from './context';
import { loadRoute, usesDatabaseStore } from './route-loader';

/** `workflow wake`. */
export async function runWorkflowContinuation({
  positionals,
  values,
  forgeTrustedEnv,
}: CliRouteContext): Promise<number> {
  // `workflow wake schedule` installs an OS timer and never opens the store or a provider.
  const wakeSchedule = positionals[2] === 'schedule';
  const { workflowContinuationCommand, workflowWakeScheduleCommand } = await loadRoute(
    () => import('../commands/workflow-continuations'),
    wakeSchedule ? { providers: false } : { database: await usesDatabaseStore() }
  );
  if (wakeSchedule) return await workflowWakeScheduleCommand(positionals.slice(2), values);
  // Registered here, not in the command, because it lasts until the process exits.
  const fatal = values.watch === true ? await watchExitRecord() : undefined;
  try {
    const { createCliWorkflowHost } = await import('../utils/workflow-host');
    const host = await createCliWorkflowHost({ forgeTrustedEnv });
    // Loaded only when wake asks for it.
    return await workflowContinuationCommand(
      host,
      positionals.slice(2),
      values,
      async () =>
        (await import('../commands/wake-observation')).wakeObservation(host, forgeTrustedEnv),
      fatal?.failed
    );
  } catch (error) {
    fatal?.failed(error instanceof Error ? error.message : String(error));
    throw error;
  }
}

/** Records why the watch the installed wake job started exits with a failure (`recordFatalWakeExit`). */
async function watchExitRecord() {
  const [
    { followedWakeJob, recordFatalWakeExit },
    { WAKE_ENGINE_CHANGED_EXIT },
    { engineFingerprint },
  ] = await Promise.all([
    import('../commands/wake-job'),
    import('../commands/workflow-continuations'),
    import('../utils/engine-fingerprint'),
  ]);
  return recordFatalWakeExit(
    await followedWakeJob(true, engineFingerprint()),
    WAKE_ENGINE_CHANGED_EXIT
  );
}

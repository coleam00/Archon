/**
 * The route for `archon workflow wake|signal`, which runs before the project gate: wake
 * passes over the whole install, and a signal names its run.
 */
import { type CliRouteContext } from './context';
import { loadRoute, usesDatabaseStore } from './route-loader';

/** `workflow wake|signal`. */
export async function runWorkflowContinuation(
  { positionals, values, forgeTrustedEnv }: CliRouteContext,
  subcommand: 'wake' | 'signal'
): Promise<number> {
  // `workflow wake schedule` installs an OS timer and never opens the store or a provider.
  const wakeSchedule = subcommand === 'wake' && positionals[2] === 'schedule';
  const { workflowContinuationCommand, workflowWakeScheduleCommand } = await loadRoute(
    () => import('../commands/workflow-continuations'),
    wakeSchedule ? { providers: false } : { database: await usesDatabaseStore() }
  );
  if (wakeSchedule) return await workflowWakeScheduleCommand(positionals.slice(2), values);
  // Registered here, not in the command, because it lasts until the process exits.
  const fatal =
    subcommand === 'wake' && values.watch === true && values.scheduled === true
      ? await watchExitRecord()
      : undefined;
  try {
    const { createCliWorkflowHost } = await import('../utils/workflow-host');
    const host = await createCliWorkflowHost({ forgeTrustedEnv });
    // Loaded only when wake asks for it, so `signal` never loads the source plugins.
    return await workflowContinuationCommand(
      host,
      subcommand,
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
  return recordFatalWakeExit(followedWakeJob(true, engineFingerprint()), WAKE_ENGINE_CHANGED_EXIT);
}

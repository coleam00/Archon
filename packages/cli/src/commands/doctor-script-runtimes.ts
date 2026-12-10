import {
  SCRIPT_RUNTIME_INSTALL_HINTS,
  type ScriptRuntime,
  scriptRuntimeOnHostPath,
} from '@archon/workflows/script-runtime';
import { scriptRuntimesOf } from '@archon/workflows/validator';
import type { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import type { CheckResult } from './doctor-check';

const RUNTIMES: readonly ScriptRuntime[] = ['bun', 'uv'];

const row = (status: CheckResult['status'], message: string): CheckResult => ({
  label: 'Script runtimes',
  status,
  message,
});

/** The row when the workflows could not be read. */
export const scriptRuntimesSkipped = (reason: string): CheckResult => row('skip', reason);

/**
 * One warning per script runtime that discovered workflows run and a run on this host would
 * not find, with how many distinct workflows need it. The lookup is the run's own, on the
 * PATH the project's `env:` gives it. A warning, not a failure: workflows that need no
 * missing runtime still run.
 */
export function checkScriptRuntimes(
  workflows: Awaited<ReturnType<typeof discoverWorkflowsWithConfig>>['workflows'],
  envVars: Readonly<Record<string, string>> | undefined
): CheckResult | CheckResult[] {
  const needed = new Map<ScriptRuntime, number>();
  for (const { workflow } of workflows)
    for (const runtime of scriptRuntimesOf(workflow))
      needed.set(runtime, (needed.get(runtime) ?? 0) + 1);
  const runtimes = RUNTIMES.filter(runtime => needed.has(runtime));
  if (runtimes.length === 0) return row('pass', 'No discovered workflow runs a bun or uv script');
  const missing = runtimes.filter(runtime => !scriptRuntimeOnHostPath(runtime, envVars));
  if (missing.length === 0) return row('pass', `${runtimes.join(', ')} found on this host's PATH`);
  return missing.map(runtime =>
    row(
      'warn',
      `\`${runtime}\` was not found on this host's PATH; ${needed.get(runtime)} workflow(s) run \`${runtime}\` script nodes and fail when run on this host. ${SCRIPT_RUNTIME_INSTALL_HINTS[runtime]}`
    )
  );
}

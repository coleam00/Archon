import {
  bunRunsOnOwnBun,
  SCRIPT_RUNTIME_INSTALL_HINTS,
  type ScriptRuntime,
  type ScriptRuntimeHost,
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

const WHERE = 'the PATH a run from this directory gets on this host';
const OWN_BUN = "bun runs on this Archon's own Bun";

/**
 * One warning per script runtime that discovered workflows run and the run's own lookup does
 * not find from `host`, with how many distinct workflows need it. A run's checkout may be a
 * worktree of this directory, so the row says where it looked rather than that a run will
 * fail. A warning, not a failure: workflows that need no missing runtime still run. Where
 * `bunRunsOnOwnBun` holds, bun is not looked up, and the row says it runs on Archon's own Bun.
 */
export function checkScriptRuntimes(
  workflows: Awaited<ReturnType<typeof discoverWorkflowsWithConfig>>['workflows'],
  host: ScriptRuntimeHost
): CheckResult | CheckResult[] {
  const needed = new Map<ScriptRuntime, number>();
  for (const { workflow } of workflows)
    for (const runtime of scriptRuntimesOf(workflow))
      needed.set(runtime, (needed.get(runtime) ?? 0) + 1);
  const runtimes = RUNTIMES.filter(runtime => needed.has(runtime));
  if (runtimes.length === 0) return row('pass', 'No discovered workflow runs a bun or uv script');
  const ownBun = runtimes.includes('bun') && bunRunsOnOwnBun();
  const lookedUp = runtimes.filter(runtime => !(ownBun && runtime === 'bun'));
  const missing = lookedUp.filter(runtime => !scriptRuntimeOnHostPath(runtime, host));
  if (missing.length === 0) {
    const found = lookedUp.length > 0 ? [`${lookedUp.join(', ')} found on ${WHERE}`] : [];
    return row('pass', [...(ownBun ? [OWN_BUN] : []), ...found].join('; '));
  }
  return missing.map(runtime =>
    row(
      'warn',
      `\`${runtime}\` was not found on ${WHERE}; ${needed.get(runtime)} workflow(s) have \`${runtime}\` script nodes and need it. ${SCRIPT_RUNTIME_INSTALL_HINTS[runtime]}`
    )
  );
}

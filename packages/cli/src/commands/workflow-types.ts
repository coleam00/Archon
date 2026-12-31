import { loadConfig } from '@archon/core/config/config-loader';
import { generateOutputTypes, OutputTypesTargetError } from '@archon/workflows/output-types';
import { writeJsonLine, writeStderr, writeStdout } from '../utils/stdout';
import type { PlainExit } from '../utils/exit-codes';
import { refused } from '../utils/print-refusal';

/**
 * `workflow types`: generate, or with `--check` compare, the TypeScript of a pack's or
 * workflow's declared node outputs. Returns the exit code: 1 only for a stale check. A target that
 * names none or several is refused.
 */
export async function workflowTypesCommand(
  invokingCwd: string,
  target: string,
  options: { json?: boolean; check?: boolean; out?: string } = {}
): Promise<PlainExit> {
  const { resolveDiscoveryCwd } = await import('../utils/project-cwd');
  const cwd = await resolveDiscoveryCwd(invokingCwd);
  const config = await loadConfig(cwd);
  const result = await generateOutputTypes({
    cwd,
    targetCwd: invokingCwd,
    target,
    check: options.check === true,
    envVarNames: Object.keys(config.envVars ?? {}),
    ...(options.out !== undefined ? { out: options.out } : {}),
  }).catch((error: unknown) => {
    if (!(error instanceof OutputTypesTargetError)) throw error;
    throw refused('workflow types', {
      code: error.names === 'none' ? 'unknown_workflow' : 'workflow_ambiguous',
      message: error.message,
    });
  });
  // Beside the result, never in it: the JSON document has no field for it.
  const { notice, ...document } = result;
  if (notice !== undefined) await writeStderr(`${notice}\n`);
  const stale = result.status === 'stale';
  if (options.json) {
    await writeJsonLine({ ok: !stale, ...document });
  } else if (stale) {
    const out = options.out === undefined ? '' : ` --out ${options.out}`;
    console.error(
      `Error: ${result.path} is missing or stale. Run 'archon workflow types ${target}${out}' and commit the result.`
    );
  } else {
    const counts = `${String(result.nodes)} node output(s) in ${String(result.workflows)} workflow(s)`;
    const verb = { written: 'Wrote', unchanged: 'Unchanged:', current: 'Up to date:' }[
      result.status
    ];
    await writeStdout(`${verb} ${result.path} (${counts})\n`);
  }
  return stale ? 1 : 0;
}

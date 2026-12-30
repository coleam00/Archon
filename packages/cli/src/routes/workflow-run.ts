/**
 * The `workflow` commands beside the `runStart` operation that `workflow run` is: a resume's
 * detached owner, `workflow try` (a start from a local checkout, through `runStart`) and
 * `workflow dry-run` (a trace that starts nothing).
 */
import { resolve } from 'path';
import { fail } from './context';
import type { WorkflowCommandRoute } from './workflow';
import type { CliExit, PlainExit } from '../utils/exit-codes';

/** `workflow run --internal-resume-run <run-id>`: the detached owner a resume starts (`cliContinueRun`). */
export async function runResumeOwner(route: WorkflowCommandRoute): Promise<PlainExit> {
  // The run's record names what it continues, so it reads nothing else of its argv.
  await route.commands.cliContinueResumedRun(
    route.values['internal-resume-run'] as string,
    route.forgeTrustedEnv
  );
  return 0;
}

/** `workflow try [--source <dir>]`: `runStart`'s flags, on a start that reads `<dir>` as it is. */
export async function runWorkflowTry(route: WorkflowCommandRoute): Promise<CliExit> {
  const { positionals, values, json, cwd, forgeTrustedEnv } = route;
  if (positionals[2] !== undefined)
    return await fail(
      json,
      `'${positionals[2]}' does not apply to this command; name the workflow with --workflow.`
    );
  const source = typeof values.source === 'string' ? values.source : '.';
  return await route.commands.workflowTryCommand(values, json, { forgeTrustedEnv, cwd, source });
}

/**
 * Parse `--input-file name=path` with the `--input` grammar and resolve each path from the
 * invocation's `--cwd`, as `--config` is: the gate moves the dry run's cwd to the checkout root.
 */
async function resolveInputFilePaths(
  cwd: string,
  assignments: string[] | undefined
): Promise<Record<string, string> | undefined> {
  if (!assignments) return undefined;
  const { parseInputAssignments } = await import('@archon/workflows/workflow-inputs');
  return Object.fromEntries(
    Object.entries(parseInputAssignments(assignments, 'path')).map(([name, path]) => [
      name,
      resolve(cwd, path),
    ])
  );
}

/** `workflow dry-run <name>`: trace a workflow through the simulator; no run is created. */
export async function runWorkflowDryRun(route: WorkflowCommandRoute): Promise<PlainExit> {
  const { positionals, values, json, cwd, effectiveCwd } = route;
  const workflowName = positionals[2];
  if (workflowName === undefined || positionals[3] !== undefined)
    return await fail(
      json,
      'Usage: archon workflow dry-run <name> [--message <text>] [--input <name=value>]... [--stubs <path>] [--json]'
    );
  return await route.commands.workflowDryRunCommand(
    effectiveCwd,
    workflowName,
    (values.message as string | undefined) ?? '',
    {
      json,
      quiet: values.quiet as boolean | undefined,
      stubsPath: values.stubs as string | undefined,
      stubsInitPath: values['stubs-init'] as string | undefined,
      defaultStubs: values['default-stubs'] as boolean | undefined,
      execCode: values['exec-code'] as boolean | undefined,
      inputs: values.input as string[] | undefined,
      inputFiles: await resolveInputFilePaths(cwd, values['input-file'] as string[] | undefined),
      modelAssignments: values.model as string[] | undefined,
      configPath: typeof values.config === 'string' ? resolve(cwd, values.config) : undefined,
    }
  );
}

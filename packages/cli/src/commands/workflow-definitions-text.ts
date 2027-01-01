import { baseRefName } from '@archon/workflows/workflow-source';
import { readWorkflowSourceState, type WorkflowRun } from '@archon/workflows/schemas/workflow-run';

/**
 * Where a run's definitions came from, when it read them from the base branch: the commit,
 * the commit its code started at when that differs (a continued or reused checkout), and
 * every file taken from a checkout, so a forgotten local edit shows. A run from an explicit
 * source prints the same for its pack settings, which are the project's.
 */
export function definitionLines(
  run: Pick<WorkflowRun, 'metadata' | 'checkout_baseline'>
): string[] {
  const state = readWorkflowSourceState(run.metadata);
  if (state.kind !== 'recorded') return [];
  const { definitions, pack_settings: settings } = state.record;
  if (definitions?.from !== 'base') {
    // The definitions block below covers the settings of a base run.
    if (!settings) return [];
    return [
      `  Pack settings: ${baseRefName(settings)} at ${settings.commit.slice(0, 12)}`,
      ...fileLines(`Local settings files from ${settings.checkout}`, settings.local_files),
    ];
  }
  const code = run.checkout_baseline?.kind === 'git' ? run.checkout_baseline.commit : null;
  const differs =
    code && code !== definitions.commit ? `; code starts at ${code.slice(0, 12)}` : '';
  const { run_files: runFiles } = definitions;
  return [
    `  Definitions: ${baseRefName(definitions)} at ${definitions.commit.slice(0, 12)}${differs}`,
    ...fileLines(`Local files from ${definitions.checkout}`, definitions.local_files),
    ...(runFiles
      ? fileLines(`Files from the parent run's checkout ${runFiles.checkout}`, runFiles.files)
      : []),
  ];
}

function fileLines(title: string, files: readonly { change: string; path: string }[]): string[] {
  if (files.length === 0) return [];
  return [`  ${title}:`, ...files.map(file => `    ${file.change} ${file.path}`)];
}

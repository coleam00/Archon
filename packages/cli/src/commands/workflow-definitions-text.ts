import { baseRefName } from '@archon/workflows/workflow-source';
import { readWorkflowSourceState, type WorkflowRun } from '@archon/workflows/schemas/workflow-run';

/**
 * Where a run's definitions came from, when it read them from the base branch: the commit,
 * the commit its code started at when that differs (a continued or reused checkout), and
 * every file taken from a checkout, so a forgotten local edit shows. A run from an explicit
 * source prints the same for its pack settings, which are the project's.
 */
export function printDefinitions(run: Pick<WorkflowRun, 'metadata' | 'checkout_baseline'>): void {
  const state = readWorkflowSourceState(run.metadata);
  if (state.kind !== 'recorded') return;
  const { definitions, pack_settings: settings } = state.record;
  if (definitions?.from !== 'base') {
    // The definitions block below covers the settings of a base run.
    if (settings) {
      console.log(`  Pack settings: ${baseRefName(settings)} at ${settings.commit.slice(0, 12)}`);
      printFiles(`Local settings files from ${settings.checkout}`, settings.local_files);
    }
    return;
  }
  const code = run.checkout_baseline?.kind === 'git' ? run.checkout_baseline.commit : null;
  const differs =
    code && code !== definitions.commit ? `; code starts at ${code.slice(0, 12)}` : '';
  console.log(
    `  Definitions: ${baseRefName(definitions)} at ${definitions.commit.slice(0, 12)}${differs}`
  );
  printFiles(`Local files from ${definitions.checkout}`, definitions.local_files);
  if (definitions.run_files)
    printFiles(
      `Files from the parent run's checkout ${definitions.run_files.checkout}`,
      definitions.run_files.files
    );
}

function printFiles(title: string, files: readonly { change: string; path: string }[]): void {
  if (files.length === 0) return;
  console.log(`  ${title}:`);
  for (const file of files) console.log(`    ${file.change} ${file.path}`);
}

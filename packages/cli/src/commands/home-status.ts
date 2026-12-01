/**
 * `archon home status`: what the Archon home holds, per project and kind of file, and what
 * the next retention pass would free. Reads only; `readHomeReport` owns every figure.
 */
import {
  HOME_CATEGORIES,
  readHomeReport,
  type CategoryBytes,
  type HomeCategory,
  type HomeReport,
} from '@archon/core/services/cleanup/home-report';
import type { RetentionKeptReason } from '@archon/core/services/cleanup/run-retention';
import { getArchonConfigPath } from '@archon/paths/archon-paths';
import type { IWorkflowStore } from '@archon/workflows/store';
import { writeJsonLine } from '../utils/stdout';
import { KEPT_REASONS, UNLOCATED_REASONS, formatBytes } from './workflow-cleanup';

const STORE_NAMES: Record<HomeReport['store']['kind'], string> = {
  files: 'file store',
  sqlite: 'SQLite database',
  postgresql: 'PostgreSQL database',
};

const COLUMNS = ['total', 'held', 'eligible', 'orphan', 'recent'] as const;

function table(categories: Record<HomeCategory, CategoryBytes>): string[] {
  const cell = (text: string, width: number) => text.padStart(width);
  const lines = [`  ${'kind'.padEnd(10)}${COLUMNS.map(column => cell(column, 11)).join('')}`];
  for (const category of HOME_CATEGORIES) {
    const bytes = categories[category];
    lines.push(
      `  ${category.padEnd(10)}${COLUMNS.map(column => cell(formatBytes(bytes[column]), 11)).join('')}`
    );
  }
  return lines;
}

function header(report: HomeReport): string {
  const retention =
    report.days === false
      ? `run-file retention is off (retention.days: false in ${getArchonConfigPath()})`
      : `retention frees the files of runs that ended more than ${String(report.days)} days ago`;
  const store = `${STORE_NAMES[report.store.kind]} ${formatBytes(report.store.bytes)}, ${report.store.events.toLocaleString('en-US')} event rows`;
  return `Archon home ${report.home}: ${formatBytes(report.total)}; ${store}; ${retention}.`;
}

function render(report: HomeReport): void {
  console.log(header(report));
  for (const project of report.projects) {
    console.log('');
    const runs =
      project.eligibleRuns > 0
        ? `, ${String(project.eligibleRuns)} run(s) the next pass clears whole`
        : '';
    console.log(`${project.key}: ${formatBytes(project.total)}${runs}`);
    for (const line of table(project.categories)) console.log(line);
    for (const { path, linksTo } of project.outside)
      console.log(`  Not measured: ${path} is ${linksTo}, outside the workspaces root.`);
  }
  if (report.projects.length > 1) {
    console.log('');
    console.log('All projects:');
    for (const line of table(report.totals)) console.log(line);
  }
  console.log('');
  console.log(`Legacy worktrees (outside any project): ${formatBytes(report.globalWorktrees)}`);
  console.log(`Other files in the home: ${formatBytes(report.other)}`);

  const kept = new Map<RetentionKeptReason, number>();
  for (const { reason } of report.kept) kept.set(reason, (kept.get(reason) ?? 0) + 1);
  for (const [reason, count] of kept)
    console.log(`Kept ${String(count)} run(s) past the window: ${KEPT_REASONS[reason]}.`);
  for (const { runId, reason } of report.unlocated)
    console.log(`Left ${runId}: ${UNLOCATED_REASONS[reason]}.`);
  if (report.measuredWhileChanging)
    console.log(
      'Files changed while they were measured, so some parts measured larger than their whole; held shows 0 where that happened.'
    );

  const sum = (part: keyof CategoryBytes) =>
    HOME_CATEGORIES.reduce((total, category) => total + report.totals[category][part], 0);
  if (report.days !== false)
    console.log(
      `Next retention pass would free ${formatBytes(sum('eligible'))} (\`archon workflow cleanup --retention --yes\` frees it now).`
    );
  const orphans = sum('orphan');
  if (orphans > 0)
    console.log(
      `Orphans: ${formatBytes(orphans)} (\`archon workflow cleanup --orphans\` lists them).`
    );
}

/** Exits 1 when a path could not be checked or measured; the rest of the report stands. */
export async function homeStatusCommand(
  host: {
    deps: {
      store: Pick<
        IWorkflowStore,
        | 'listRunFilesRetention'
        | 'retireRunFiles'
        | 'getCodebase'
        | 'getWorkflowRun'
        | 'measureStorage'
      >;
    };
  },
  options: { json: boolean }
): Promise<number> {
  const report = await readHomeReport(host.deps.store);
  if (options.json) await writeJsonLine(report);
  else {
    render(report);
    if (report.failed.length > 0) {
      console.error(`Could not check or measure ${String(report.failed.length)} path(s):`);
      for (const { path, error } of report.failed) console.error(`  ${path}: ${error}`);
    }
  }
  return report.failed.length > 0 ? 1 : 0;
}

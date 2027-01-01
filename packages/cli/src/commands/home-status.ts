/**
 * `archon home status`: what the Archon home holds, per project and kind of file, and what
 * the next retention pass would free. It opens the store for inspection only, so it creates,
 * migrates and writes nothing; `readHomeReport` owns every figure.
 */
import {
  HOME_CATEGORIES,
  readHomeReport,
  type CategoryBytes,
  type HomeCategory,
  type HomeReport,
} from '@archon/core/services/cleanup/home-report';
import type { StoreInspection } from '@archon/core/services/cleanup/store-inspection';
import type { RetentionKeptReason } from '@archon/core/services/cleanup/reports';
import { getArchonConfigPath } from '@archon/paths/archon-paths';
import { projectLabel } from '@archon/workflows/schemas/registered-project';
import { writeJsonLine } from '../utils/stdout';
import { KEPT_REASONS, UNLOCATED_REASONS, formatBytes } from './run-cleanup-operation-text';
import type { PlainExit } from '../utils/exit-codes';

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
    const incomplete = bytes.complete ? '' : '  (incomplete: a path could not be read)';
    lines.push(
      `  ${category.padEnd(10)}${COLUMNS.map(column => cell(formatBytes(bytes[column]), 11)).join('')}${incomplete}`
    );
  }
  return lines;
}

function linked(paths: HomeReport['outside']): void {
  for (const { path, linksTo } of paths)
    console.log(`  Not measured: ${path} links to ${linksTo}.`);
}

/** What the next pass does to the event rows, from its own dry run. */
function nextPassEvents(nextPass: HomeReport['store']['nextPass']): string {
  if (nextPass === null) return '';
  if ('kept' in nextPass) return ' Retention keeps every event: the file store only appends.';
  return ` The next pass removes ${nextPass.removed.toLocaleString('en-US')} of them (streamed provider text and heartbeats of runs past the window); every run's row stays.`;
}

/** The copies of deleted events a database keeps, and what removes those of deleted runs. */
function archivedEvents({ archivedEvents, deletedRunEvents }: HomeReport['store']): string {
  if (archivedEvents === 0) return '';
  const copies = ` It also keeps copies of ${archivedEvents.toLocaleString('en-US')} deleted event rows`;
  if (deletedRunEvents === 0) return `${copies}.`;
  return `${copies}, ${deletedRunEvents.toLocaleString('en-US')} of them of deleted runs: \`archon workflow cleanup --days <n>\` counts those with the runs that ended more than <n> days ago, and with --yes removes both.`;
}

function render(report: HomeReport): void {
  const retention =
    report.days === false
      ? `run-file retention is off (retention.days: false in ${getArchonConfigPath()})`
      : `retention frees the files of runs that ended more than ${String(report.days)} days ago`;
  console.log(`Archon home ${report.home}: ${formatBytes(report.total)}; ${retention}.`);
  const { store } = report;
  const unattributed =
    store.unattributedEvents > 0
      ? `, ${store.unattributedEvents.toLocaleString('en-US')} of them of runs no project can be found for`
      : '';
  console.log(
    `${STORE_NAMES[store.kind]}${store.inHome ? '' : ' (not in the home)'}: ${formatBytes(store.bytes)} shared by every project, ${store.events.toLocaleString('en-US')} event rows${unattributed}.${nextPassEvents(store.nextPass)}${archivedEvents(store)}`
  );
  for (const project of report.projects) {
    console.log('');
    const runs =
      project.eligibleRuns > 0
        ? `, ${String(project.eligibleRuns)} run(s) the next pass clears whole`
        : '';
    console.log(
      `${projectLabel(project.key, project.project)}: ${formatBytes(project.total)}, ${project.events.toLocaleString('en-US')} event rows${runs}`
    );
    for (const line of table(project.categories)) console.log(line);
    linked(project.outside);
  }
  if (report.projects.length > 1) {
    console.log('');
    console.log('All projects:');
    for (const line of table(report.totals)) console.log(line);
  }
  console.log('');
  linked(report.outside);
  console.log(`Legacy worktrees (outside any project): ${formatBytes(report.globalWorktrees)}`);
  console.log(`Other files in the home: ${formatBytes(report.other)}`);

  const kept = new Map<RetentionKeptReason, number>();
  for (const { reason } of report.kept) kept.set(reason, (kept.get(reason) ?? 0) + 1);
  for (const [reason, count] of kept)
    console.log(`Kept ${String(count)} run(s) past the window: ${KEPT_REASONS[reason]}.`);
  for (const { runId, reason } of report.unlocated)
    console.log(`Left ${runId}: ${UNLOCATED_REASONS[reason]}.`);

  const sum = (part: 'eligible' | 'orphan') =>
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

/**
 * Exits 1 when a path could not be read, checked or removed by the pass's dry run; the rest
 * of the report stands, and the figures that path belongs to are marked incomplete.
 */
export async function homeStatusCommand(
  inspection: StoreInspection,
  options: { json: boolean }
): Promise<PlainExit> {
  const report = await readHomeReport(inspection);
  if (options.json) await writeJsonLine(report);
  else {
    render(report);
    if (report.failed.length > 0) {
      console.error(
        `Could not read, check or remove ${String(report.failed.length)} path(s); the figures above may leave them out:`
      );
      for (const { path, error } of report.failed) console.error(`  ${path}: ${error}`);
    }
  }
  return report.complete ? 0 : 1;
}

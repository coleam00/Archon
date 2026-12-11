/**
 * How the isolation operations (`isolation list`, `isolation cleanup --days <n>`,
 * `isolation cleanup --merged`) read as CLI text. The commands themselves are the operator
 * table's (`./operator-operations`); a project's remote reaches here already masked.
 */
import type {
  CleanupMergedResult,
  CleanupStaleResult,
  MergedCleanupProject,
  isolationOperationEntries,
} from '@archon/core/operations/isolation-operations';
import type { GoneCheckoutRelease } from '@archon/core/services/cleanup/reports';
import type { ResultOf } from '@archon/core/operations/operation';
import type { OperationText } from './operator-operations';

type IsolationEntries = typeof isolationOperationEntries;
type EnvironmentList = ResultOf<IsolationEntries['environments']>;

function projectName(project: { repositoryUrl: string | null; path: string }): string {
  return project.repositoryUrl ?? project.path;
}

function environmentsText({
  projects,
  totalEnvironments,
  ghostsReconciled,
  containers,
}: EnvironmentList): string {
  const lines: string[] = [];
  if (projects.length === 0) {
    lines.push('No active worktree environments.');
  }
  for (const project of projects) {
    lines.push(`\n${projectName(project)}:`);
    for (const env of project.environments) {
      lines.push(
        `  ${env.branchName}`,
        `    Path: ${env.workingPath}`,
        `    Type: ${env.workflowType} | Platform: ${env.createdByPlatform ?? 'unknown'} | Last activity: ${String(Math.floor(env.daysSinceActivity))}d ago`
      );
      if (env.cleanupSkipReason) lines.push(`    Cleanup skipped: ${env.cleanupSkipReason}`);
    }
  }
  if (ghostsReconciled > 0)
    lines.push(
      `\nReconciled ${String(ghostsReconciled)} ghost environment(s) (missing from disk).`
    );
  if (projects.length > 0)
    lines.push(
      totalEnvironments === 0
        ? 'No active isolation environments.'
        : `\nTotal: ${String(totalEnvironments)} worktree environment(s)`
    );
  // A paused run's container shows here (awaiting approve/resume) and is never auto-pruned.
  if (containers.length > 0) {
    lines.push('\nContainer environments (folder projects):');
    for (const c of containers) {
      const runPart =
        c.runStatus === 'lookup-failed'
          ? 'run lookup failed'
          : c.runId
            ? `run ${c.runId.slice(0, 8)} (${String(c.runStatus)})`
            : 'no run (orphan)';
      lines.push(
        `  ${c.envId.slice(0, 8)} — ${c.codebaseName}`,
        `    Path: ${c.workingPath}`,
        `    ${runPart} | Age: ${String(c.ageDays)}d`
      );
    }
    lines.push(`\nTotal: ${String(containers.length)} container environment(s)`);
  }
  return lines.join('\n').replace(/^\n/, '');
}

function staleWorktreeLines(
  env: CleanupStaleResult['worktrees']['environments'][number]
): string[] {
  const lines = [`\nCleaning: ${env.branchName}`, `  Path: ${env.workingPath}`];
  for (const warning of env.warnings) lines.push(`  Warning: ${warning}`);
  switch (env.outcome) {
    case 'cleaned':
      lines.push(
        env.released
          ? `  Status: Cleaned (failed run ${env.released.runId.slice(0, 8)} released: ${env.released.reason})`
          : '  Status: Cleaned'
      );
      break;
    case 'skipped':
      lines.push(`  Status: Skipped — ${env.reason}`);
      break;
    case 'failed':
      lines.push(`  Status: Failed - ${env.reason}`);
  }
  return lines;
}

function containerCleanupLines({ removed, skipped, errors }: CleanupStaleResult['containers']) {
  if (removed.length + skipped.length + errors.length === 0) return [];
  return [
    '\nContainer environments:',
    ...removed.map(id => `  Removed: ${id.slice(0, 8)}`),
    ...skipped.map(s => `  Skipped: ${s.id.slice(0, 8)} — ${s.reason}`),
    ...errors.map(e => `  Failed: ${e.id.slice(0, 8)} — ${e.error}`),
    `Container cleanup: ${String(removed.length)} removed, ${String(skipped.length)} skipped, ${String(errors.length)} failed`,
  ];
}

function cleanupStaleText(result: CleanupStaleResult): string {
  const { days, reconciliation, worktrees } = result;
  const lines: string[] = [];
  if (reconciliation.ghostsReconciled > 0)
    lines.push(
      `Reconciled ${String(reconciliation.ghostsReconciled)} ghost environment(s) (missing from disk).`
    );
  for (const { branchName, reason } of reconciliation.unknownPlatform)
    lines.push(`Skipped: ${branchName} (${reason})`);
  lines.push(
    worktrees.environments.length === 0
      ? `No worktree environments inactive for ${String(days)}+ days found.`
      : `Found ${String(worktrees.environments.length)} worktree environment(s) inactive for ${String(days)}+ days:`
  );
  for (const env of worktrees.environments) lines.push(...staleWorktreeLines(env));
  lines.push(
    `\nCleanup complete: ${String(worktrees.cleaned)} cleaned, ${String(worktrees.skipped)} skipped, ${String(worktrees.failed)} failed`,
    ...containerCleanupLines(result.containers)
  );
  return lines.join('\n');
}

function goneReleaseLine(release: GoneCheckoutRelease): string {
  switch (release.kind) {
    case 'released': {
      const directory = {
        removed: `${release.workingPath} removed`,
        'already-gone': 'already gone',
        'kept-outside-base': `kept ${release.workingPath}: outside Archon's worktree base`,
      }[release.directory];
      return `  Released: ${release.branchName} (${directory})`;
    }
    case 'held':
    case 'refused':
      return `  Skipped: ${release.branchName} (${release.reason})`;
    case 'failed':
      return `  Failed: ${release.branchName} (${release.error})`;
  }
}

function mergedProjectLines(project: MergedCleanupProject): string[] {
  const lines = [`\nChecking ${projectName(project)}...`];
  switch (project.kind) {
    case 'swept': {
      const { result } = project;
      lines.push(
        ...result.removed.map(branch => `  Cleaned: ${branch}`),
        ...result.releasedFailedRuns.map(
          ({ branchName, runId, reason }) =>
            `  Released failed run ${runId.slice(0, 8)} (${reason}): ${branchName}`
        ),
        ...result.warnings.map(({ branchName, message }) => `  Warning: ${branchName}: ${message}`),
        ...result.skipped.map(skip => `  Skipped: ${skip.branchName} (${skip.reason})`),
        ...result.errors.map(failure => `  Failed: ${failure.branchName} (${failure.error})`)
      );
      break;
    }
    case 'repository-gone':
      if (project.released) {
        lines.push(...project.releases.map(goneReleaseLine));
        break;
      }
      lines.push(
        `  Repository gone: ${project.path} does not exist; its environments were not checked.`,
        ...project.environments.map(
          ({ branchName, workingPath }) => `    ${branchName}: ${workingPath}`
        ),
        "  To release these records and delete their directories inside Archon's worktree base, " +
          'run: archon isolation cleanup --merged --release-gone'
      );
      break;
    case 'failed':
      lines.push(`  Error processing codebase: ${project.error}`);
  }
  return lines;
}

function cleanupMergedText({ projects, totals }: CleanupMergedResult): string {
  if (projects.length === 0) return 'No codebases with active worktrees found.';
  const notChecked =
    totals.notChecked > 0 ? `, ${String(totals.notChecked)} not checked (repository gone)` : '';
  return [
    ...projects.flatMap(mergedProjectLines),
    `\nMerged cleanup complete: ${String(totals.cleaned)} cleaned, ${String(totals.skipped)} skipped, ${String(totals.failed)} failed${notChecked}`,
  ]
    .join('\n')
    .replace(/^\n/, '');
}

/** What each isolation operation prints. */
export const ISOLATION_OPERATION_TEXT: {
  [Name in keyof IsolationEntries]: OperationText<IsolationEntries[Name]>;
} = {
  environments: { text: async result => environmentsText(result) },
  cleanupStale: { text: async result => cleanupStaleText(result) },
  cleanupMerged: { text: async result => cleanupMergedText(result) },
};

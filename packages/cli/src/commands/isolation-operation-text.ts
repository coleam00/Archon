/**
 * How the isolation operations (`isolation list`, `isolation cleanup --days <n>`,
 * `isolation cleanup --merged`, `isolation complete`) read as CLI text. The commands
 * themselves are the operator table's (`./operator-operations`); a project's remote reaches
 * here already masked.
 */
import type {
  CleanupMergedResult,
  CleanupStaleResult,
  MergedCleanupProject,
  StaleCleanupProject,
  StaleWorktreeCleanup,
  isolationOperationEntries,
} from '@archon/core/operations/isolation-operations';
import type { CompleteBranchResult } from '@archon/core/operations/isolation-complete';
import type {
  ContainerCleanupReport,
  GoneCheckoutRelease,
  KeptGoneCheckouts,
  MergedCleanupTotals,
} from '@archon/core/services/cleanup/reports';
import type { ResultOf } from '@archon/core/operations/operation';
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { kebab } from '@archon/core/operations/operation-names';
import type { OperationText } from './operator-operations';

type IsolationEntries = typeof isolationOperationEntries;
type EnvironmentList = ResultOf<IsolationEntries['isolationList']>;

/** The name a project has in what these commands print. */
export function projectName(project: { repositoryUrl: string | null; path: string }): string {
  return project.repositoryUrl ?? project.path;
}

function listedProjectLines(project: EnvironmentList['projects'][number]): string[] {
  return [
    `\n${projectName(project)}:`,
    ...(project.problem ? [`  Problem: ${project.problem.message}`] : []),
    ...project.environments.flatMap(env => [
      `  ${env.branchName}`,
      `    Path: ${env.workingPath}`,
      `    Type: ${env.workflowType} | Platform: ${env.createdByPlatform ?? 'unknown'} | Last activity: ${String(Math.floor(env.daysSinceActivity))}d ago`,
      ...(env.cleanupSkipReason ? [`    Cleanup skipped: ${env.cleanupSkipReason}`] : []),
    ]),
  ];
}

function containerRunText(c: EnvironmentList['containers'][number]): string {
  if (c.runStatus === 'lookup-failed') return 'run lookup failed';
  return c.runId ? `run ${c.runId} (${String(c.runStatus)})` : 'no run (orphan)';
}

// A paused run's container shows here (awaiting answer/resume) and is never auto-pruned.
function listedContainerLines(containers: EnvironmentList['containers']): string[] {
  if (containers.length === 0) return [];
  return [
    '\nContainer environments (folder projects):',
    ...containers.flatMap(c => [
      `  ${c.envId.slice(0, 8)} — ${c.codebaseName}`,
      `    Path: ${c.workingPath}`,
      `    ${containerRunText(c)} | Age: ${String(c.ageDays)}d`,
    ]),
    `\nTotal: ${String(containers.length)} container environment(s)`,
  ];
}

function environmentsText({ projects, totalEnvironments, containers }: EnvironmentList): string {
  const projectLines =
    projects.length === 0
      ? ['No active worktree environments.']
      : [
          ...projects.flatMap(listedProjectLines),
          totalEnvironments === 0
            ? 'No active isolation environments.'
            : `\nTotal: ${String(totalEnvironments)} worktree environment(s)`,
        ];
  return [...projectLines, ...listedContainerLines(containers)].join('\n').replace(/^\n/, '');
}

function staleWorktreeLines(env: StaleWorktreeCleanup): string[] {
  const lines = [`  Cleaning: ${env.branchName}`, `    Path: ${env.workingPath}`];
  for (const warning of env.warnings) lines.push(`    Warning: ${warning}`);
  switch (env.outcome) {
    case 'cleaned':
      lines.push(
        env.released
          ? `    Status: Cleaned (failed run ${env.released.runId.slice(0, 8)} released: ${env.released.reason})`
          : '    Status: Cleaned'
      );
      break;
    case 'skipped':
      lines.push(`    Status: Skipped — ${env.reason}`);
      break;
    case 'failed':
      lines.push(`    Status: Failed - ${env.reason}`);
  }
  return lines;
}

function containerCleanupLines({ removed, skipped, errors }: ContainerCleanupReport): string[] {
  return [
    ...removed.map(id => `  Container removed: ${id.slice(0, 8)}`),
    ...skipped.map(s => `  Container skipped: ${s.id.slice(0, 8)} — ${s.reason}`),
    ...errors.map(e => `  Container failed: ${e.id.slice(0, 8)} — ${e.error}`),
  ];
}

/** The command line of the release call a kept gone repository names, from its declaration. */
function releaseCommand({ operation, input }: KeptGoneCheckouts['release']): string {
  const { command, modeFlag } = operatorDeclarations[operation].cli;
  const flags = [modeFlag?.flag, ...Object.keys(input).map(kebab)].map(flag => `--${flag}`);
  return ['archon', ...command, ...flags].join(' ');
}

/** A gone repository's records, kept unchecked, and the command that releases them. */
function goneRepositoryLines({ reason, release, environments }: KeptGoneCheckouts): string[] {
  return [
    `  Repository gone: ${reason}.`,
    ...environments.map(({ branchName, workingPath }) => `    ${branchName}: ${workingPath}`),
    "  To release these records and delete their directories inside Archon's worktree base, " +
      `run: ${releaseCommand(release)}`,
  ];
}

function staleProjectLines(project: StaleCleanupProject): string[] {
  const lines = [`\nChecking ${projectName(project)}...`];
  if (project.repositoryGone) lines.push(...goneRepositoryLines(project.repositoryGone));
  if (project.ghostsReconciled > 0)
    lines.push(
      `  Reconciled ${String(project.ghostsReconciled)} ghost environment(s) (missing from disk).`
    );
  for (const { branchName, reason } of project.unknownPlatform)
    lines.push(`  Skipped: ${branchName} (${reason})`);
  for (const env of project.worktrees) lines.push(...staleWorktreeLines(env));
  lines.push(...containerCleanupLines(project.containers));
  if (project.error !== undefined) lines.push(`  Error processing codebase: ${project.error}`);
  return lines.length === 1 ? [...lines, '  Nothing stale.'] : lines;
}

function cleanupStaleText({ days, projects, totals }: CleanupStaleResult): string {
  if (projects.length === 0) return 'No active worktree environments.';
  return [
    `Worktrees inactive for ${String(days)}+ days and containers created ${String(days)}+ days ago:`,
    ...projects.flatMap(staleProjectLines),
    `\nCleanup complete: ${cleanupTotalsText(totals)}`,
  ].join('\n');
}

function notCheckedText(notChecked: number): string {
  return notChecked > 0 ? `, ${String(notChecked)} not checked (repository gone)` : '';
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
        ...result.notes.map(({ branchName, message }) => `  Note: ${branchName}: ${message}`),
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
      lines.push(...goneRepositoryLines(project));
      break;
    case 'failed':
      lines.push(`  Error processing codebase: ${project.error}`);
  }
  return lines;
}

/** What a cleanup came to, in numbers. */
export function cleanupTotalsText(totals: MergedCleanupTotals): string {
  return `${String(totals.cleaned)} cleaned, ${String(totals.skipped)} skipped, ${String(totals.failed)} failed${notCheckedText(totals.notChecked)}`;
}

/** What the merged cleanup did, project by project, then its totals. */
export function cleanupMergedText({ projects, totals }: CleanupMergedResult): string {
  if (projects.length === 0) return 'No codebases with active worktrees found.';
  return [
    ...projects.flatMap(mergedProjectLines),
    `\nMerged cleanup complete: ${cleanupTotalsText(totals)}`,
  ]
    .join('\n')
    .replace(/^\n/, '');
}

function completeText({ branch, warnings, notes }: CompleteBranchResult): string {
  return [
    ...notes.map(note => `Note: ${note}`),
    ...warnings.map(warning => `Warning: ${warning}`),
    `Completed: ${branch}`,
  ].join('\n');
}

/** What each isolation operation prints. */
export const ISOLATION_OPERATION_TEXT: {
  [Name in keyof IsolationEntries]: OperationText<IsolationEntries[Name]>;
} = {
  isolationList: { text: async result => environmentsText(result) },
  isolationCleanupStale: { text: async result => cleanupStaleText(result) },
  isolationCleanupMerged: { text: async result => cleanupMergedText(result) },
  isolationComplete: { text: async result => completeText(result) },
};

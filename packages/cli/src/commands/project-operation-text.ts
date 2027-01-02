/**
 * How the project operations (`archon project …`) read as CLI text. The commands are the operator
 * table's (`./operator-operations`).
 */
import type { ResultOf } from '@archon/core/operations/operation';
import type { projectOperationEntries } from '@archon/core/operations/project-operations';
import type { OperationText } from './operator-operations';

type ProjectEntries = typeof projectOperationEntries;

const UNPINNED = "the remote's default branch, or with no remote the checked-out one";

/** Why a base branch was stored without a check; none when it was checked. */
const uncheckedLines = ({
  baseBranchUnchecked,
}: Pick<ResultOf<ProjectEntries['projectSet']>, 'baseBranchUnchecked'>): string[] =>
  baseBranchUnchecked === undefined ? [] : [baseBranchUnchecked.message];

function addText(result: ResultOf<ProjectEntries['projectAdd']>): string {
  const { project, registered } = result;
  return [
    registered
      ? `Registered project ${project.name}.`
      : `Project ${project.name} is already registered; nothing changed.`,
    `ID:   ${project.id}`,
    `Kind: ${project.kind}`,
    `Key:  ${project.key}`,
    `Path: ${project.path}`,
    // A folder project has no base branch.
    ...(project.kind === 'repo' ? [`Base: ${project.baseBranch ?? UNPINNED}`] : []),
    ...uncheckedLines(result),
  ].join('\n');
}

function renameText(result: ResultOf<ProjectEntries['projectRename']>): string {
  const { project, repository, remotes = [] } = result;
  const named = `Project ${project.id} is now named ${project.name}.`;
  if (repository === undefined) return named;
  const changed =
    remotes.length === 0
      ? 'No git remote in its checkout was changed.'
      : `Changed the git remotes in its checkout: ${remotes.join(', ')}.`;
  return `${named}\nIt follows the repository ${repository}. ${changed}`;
}

/**
 * A move to the path a project already has still reconnects its worktrees, and records a Git
 * remote that lost its SSH port.
 */
function moveText(result: ResultOf<ProjectEntries['projectMove']>): string {
  const { project, previousPath, moved, remote, reconnectedWorktrees, unlinkedWorktrees } = result;
  const unchanged = remote === undefined && reconnectedWorktrees === undefined;
  return [
    moved
      ? `Moved project ${project.name} from ${previousPath} to ${project.path}.`
      : `Project ${project.name} is already at ${project.path}${unchanged ? '; nothing changed' : ''}.`,
    ...(remote === undefined
      ? []
      : [`Its recorded Git remote was ${remote.from} and is now ${remote.to}.`]),
    ...(reconnectedWorktrees === undefined
      ? []
      : ['Worktrees reconnected to it:', ...reconnectedWorktrees.map(path => `  ${path}`)]),
    ...(unlinkedWorktrees === undefined
      ? []
      : [
          'Worktrees not connected to it, left as they are:',
          ...unlinkedWorktrees.map(({ path, reason }) => `  ${path}: ${reason}`),
        ]),
  ].join('\n');
}

function removeText(result: ResultOf<ProjectEntries['projectRemove']>): string {
  const { removed, keptCheckout, keptStorage, keptWorktrees } = result;
  return [
    `Removed project ${removed.name} (${removed.id}).`,
    ...(keptWorktrees === undefined
      ? []
      : [
          'Worktree folders left on disk:',
          ...keptWorktrees.paths.map(path => `  ${path}`),
          keptWorktrees.reason,
        ]),
    ...(keptCheckout === undefined ? [] : [`Its checkout is left on disk: ${keptCheckout}`]),
    ...(keptStorage === undefined
      ? []
      : [`Its logs, artifacts and state are left on disk: ${keptStorage}`]),
  ].join('\n');
}

/** What each project operation prints. */
export const PROJECT_OPERATION_TEXT: {
  [Name in keyof ProjectEntries]: OperationText<ProjectEntries[Name]>;
} = {
  projectList: {
    text: async ({ projects }) =>
      projects.length === 0
        ? 'No projects registered.'
        : [
            'ID\tKIND\tNAME\tKEY\tPATH',
            ...projects.map(p => `${p.id}\t${p.kind}\t${p.name}\t${p.key ?? '-'}\t${p.path}`),
            ...projects.flatMap(p =>
              p.duplicateOf
                ? [
                    '',
                    `${p.name} is a second checkout of the repository ${p.duplicateOf.name} stands for.`,
                  ]
                : []
            ),
            // A row that cannot be used as stored is still listed; its repair follows the table.
            ...projects.flatMap(p => (p.problem ? ['', p.problem.message] : [])),
          ].join('\n'),
  },
  projectAdd: { text: async result => addText(result) },
  projectRename: { text: async result => renameText(result) },
  projectMove: { text: async result => moveText(result) },
  projectSet: {
    text: async result =>
      [
        result.baseBranch === null
          ? `Project ${result.project.name} has no pinned base branch: its worktrees start from ${UNPINNED}.`
          : `The base branch of project ${result.project.name} is ${result.baseBranch}: its worktrees start from it.`,
        ...uncheckedLines(result),
      ].join('\n'),
  },
  projectRemove: { text: async result => removeText(result) },
};

/**
 * How the project operations read as CLI text. The commands are the operator table's
 * (`./operator-operations`); an operation without an entry here prints its result as JSON.
 */
import type { projectOperationEntries } from '@archon/core/operations/project-operations';
import type { OperationText } from './operator-operations';

type ProjectEntries = typeof projectOperationEntries;

/** What each project operation with text prints. */
export const PROJECT_OPERATION_TEXT: {
  projectList: OperationText<ProjectEntries['projectList']>;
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
};

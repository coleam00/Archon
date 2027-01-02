/**
 * How the project variable operations (`project env set`, `list`, `unset`) read as CLI text.
 * The commands are the operator table's (`./operator-operations`).
 */
import type { projectEnvOperationEntries } from '@archon/core/operations/project-env-operations';
import type { OperationText } from './operator-operations';

type ProjectEnvEntries = typeof projectEnvOperationEntries;

/** What each project variable operation prints. */
export const PROJECT_ENV_OPERATION_TEXT: {
  [Name in keyof ProjectEnvEntries]: OperationText<ProjectEnvEntries[Name]>;
} = {
  projectEnvSet: {
    text: async ({ project, name }) => `Set ${name} for the runs of project ${project.name}.`,
  },
  projectEnvList: {
    text: async ({ project, names }) =>
      names.length === 0 ? `Project ${project.name} has no variables.` : names.join('\n'),
  },
  projectEnvUnset: {
    text: async ({ project, name }) => `Removed ${name} from project ${project.name}.`,
  },
};

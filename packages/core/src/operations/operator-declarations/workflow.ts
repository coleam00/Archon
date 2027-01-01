/** The `workflow` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

export const workflowDeclarations = declareOperations({
  workflowValidate: {
    resource: 'workflow',
    action: 'validate',
    permission: 'anyone',
    readOnly: true,
    cli: {
      // Without --project the command checks the working directory, registered or not.
      command: ['validate', 'workflows'],
      input: {
        project: {
          kind: 'string',
          required: true,
          value: '<project>',
        },
        workflow: {
          kind: 'string',
          value: '<name>',
        },
        checkout: {
          kind: 'path',
          value: '<dir>',
        },
      },
      selectedBy: 'project',
      word: 'workflow',
    },
    http: {
      method: 'get',
      summary:
        "Check a project's workflows, or one by name, as the files are in a checkout now: each problem with its workflow, node, field and how to fix it, and in checked the commit and the uncommitted files it read. Nothing is started. A start normally reads the project's base branch with the uncommitted files of its registered checkout on top, so a workflow that is only committed on another branch, or only in another worktree, can pass here and not be what a start finds",
      failure: 'Failed to check the workflows',
    },
  },
});

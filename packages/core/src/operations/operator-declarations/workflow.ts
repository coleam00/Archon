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
          description: 'The registered project to check, by id, name or key',
        },
        workflow: {
          kind: 'string',
          value: '<name>',
          description:
            "The one workflow to check; without it, the project's and the Archon home's own",
        },
        checkout: {
          kind: 'path',
          value: '<dir>',
          description:
            "The project's checkout to check, such as a worktree; without it, the registered one",
        },
      },
      selectedBy: 'project',
      words: ['workflow'],
    },
    http: {
      method: 'get',
      summary:
        "Check a project's workflows, or one by name, as the files are in a checkout now: each problem with its workflow, node, field and how to fix it, and in checked the commit and the uncommitted files it read. Nothing is started. A start normally reads the project's base branch with the uncommitted files of its registered checkout on top, so a workflow that is only committed on another branch, or only in another worktree, can pass here and not be what a start finds",
      failure: 'Failed to check the workflows',
    },
  },
});

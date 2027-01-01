/** The `event` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

export const eventDeclarations = declareOperations({
  eventList: {
    resource: 'event',
    action: 'list',
    permission: 'anyone',
    readOnly: true,
    cli: {
      input: {
        project: {
          kind: 'string',
          value: '<id|name|key>',
          description: "Only this project's bindings, by project id, project name or project key",
        },
      },
      noProjectScope: 'the event list: it names its project with --project.',
    },
    http: {
      method: 'get',
      summary:
        "List each project's event bindings with the workflow it starts, whether it is observed or delivered, when it was last read and what is wrong with it; its clock rules with their next and last time; its attention rules with their last start and how many open entries wait, not counting any the last start was told of; its fire-only bindings with the command that starts each; and the watchers that run them",
      failure: 'Failed to list the event bindings',
    },
  },
});

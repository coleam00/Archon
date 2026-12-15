/** The `itemConfig` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';
import { RUN_TARGET_SCOPE } from './scopes';

export const itemConfigDeclarations = declareOperations({
  itemConfigSet: {
    resource: 'item',
    action: 'configSet',
    // The config decides which providers and accounts the items' runs spend.
    permission: 'admin',
    cli: {
      takesAs: true,
      command: ['workflow', 'config'],
      input: {
        project: {
          kind: 'string',
          required: true,
          value: '<project>',
          description: 'The project the items are in, by id, name or key',
        },
        item: {
          kind: 'string',
          value: '<key>',
          description: 'The item to set; without it, every open item of the project',
        },
        config: {
          kind: 'string',
          required: true,
          value: '<absolute path>',
          description: 'The run config file the items run on from their next start',
        },
      },
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'Set the run config one item, or every open item of a project, runs on from its next start',
      failure: 'Failed to set the item config',
    },
  },
});

/**
 * Why `workflowValidate` checks nothing. Apart from the operation, so the CLI's help for the
 * plain `validate workflows` command takes a shared code's meaning from here.
 */
import { z } from 'zod';
import { inputInvalidRefusalSchema, refusalSet } from './operation';
import {
  projectAmbiguousRefusalSchema,
  projectTargetRefusals,
  unknownProjectRefusalSchema,
} from './run-target';

export const workflowValidateRefusals = refusalSet({
  name: 'WorkflowValidateRefusal',
  schema: z.discriminatedUnion('code', [
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    z.object({ code: z.literal('unknown_checkout'), message: z.string() }),
    z.object({
      code: z.literal('unknown_workflow'),
      message: z.string(),
      suggestions: z.array(z.string()),
      available: z.array(z.string()),
    }),
    z.object({ code: z.literal('config_refused'), message: z.string() }),
    inputInvalidRefusalSchema,
  ]),
  byCode: {
    ...projectTargetRefusals,
    unknown_checkout: {
      kind: 'unknown',
      meaning:
        "The checkout is no checkout of the project, or the project's registered one cannot be used. The message says which.",
    },
    unknown_workflow: {
      kind: 'unknown',
      meaning:
        'No workflow has this name. suggestions lists those that come close, available all of them.',
    },
    config_refused: {
      kind: 'conflict',
      meaning: 'A config file the check reads cannot be used. The message says what is wrong.',
    },
  },
});

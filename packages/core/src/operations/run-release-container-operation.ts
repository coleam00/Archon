/**
 * The release-container operation: retry the removal of an ended run's managed container,
 * the action a `container_leaked` attention item names. It is the implementation of its
 * declaration in `./operator-declarations`, joined to the table through `./run-operations`,
 * and maps the outcome of the one engine operation that carries its rules
 * (`releaseRunContainer` in `./workflow/release-container`).
 */
import { z } from 'zod';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import {
  notPermittedRefusal,
  notPermittedRefusalSchema,
  notPermittedRefusals,
  RunActionForbiddenError,
} from './run-authorization';
import {
  resolveRunTarget,
  runTargetByRun,
  runTargetRefusals,
  runTargetRefusalSchemas,
  type RunTargetDeps,
} from './run-target';
import { ReleaseContainerRefusedError, type WorkflowOperations } from './workflow-operations';

export type RunReleaseContainerDeps = RunTargetDeps & {
  operations: Pick<WorkflowOperations, 'releaseRunContainer'>;
};

const [unknownRunRefusalSchema] = runTargetRefusalSchemas;

export const runReleaseContainerRefusalSchema = z.discriminatedUnion('code', [
  unknownRunRefusalSchema,
  notPermittedRefusalSchema,
  z.object({ code: z.literal('not_ended'), message: z.string() }),
  z.object({ code: z.literal('no_container'), message: z.string() }),
  z.object({ code: z.literal('not_leaked'), message: z.string() }),
  z.object({ code: z.literal('not_released'), message: z.string() }),
  inputInvalidRefusalSchema,
]);

export const runReleaseContainerRefusals = refusalSet({
  name: 'RunReleaseContainerRefusal',
  schema: runReleaseContainerRefusalSchema,
  byCode: {
    unknown_run: runTargetRefusals.unknown_run,
    ...notPermittedRefusals,
    not_ended: {
      kind: 'conflict',
      meaning: 'The run has not ended. Its owner removes the container when it ends.',
    },
    no_container: {
      kind: 'conflict',
      meaning: 'The run ran in no managed container, or its container is already removed.',
    },
    not_leaked: {
      kind: 'conflict',
      meaning: 'The container is kept on purpose: no removal of it has failed.',
    },
    not_released: {
      kind: 'conflict',
      meaning:
        'The removal failed again, and attention keeps listing the container. The message gives the cause.',
    },
  },
});

const { refuse } = runReleaseContainerRefusals;
const operation = operationOver<RunReleaseContainerDeps>();

/** Retry the removal of an ended run's managed container that its teardown left behind. */
const runReleaseContainer = operation(operatorDeclarations.runReleaseContainer, {
  input: runTargetByRun(
    'The ended run whose managed container to remove again, by its full id, as attention lists it'
  ),
  result: z.object({
    /** The run whose container was removed, and the container's environment. */
    runId: z.string(),
    envId: z.string(),
  }),
  refusals: {
    set: runReleaseContainerRefusals,
    codes: [
      'unknown_run',
      'not_permitted',
      'not_ended',
      'no_container',
      'not_leaked',
      'not_released',
    ],
  },
  run: async (deps, input, actor) => {
    const target = await resolveRunTarget(deps, input, {
      applies: () => true,
      statePhrase: 'ended',
      takesAll: false,
    });
    if (!target.ok) {
      if (target.refusal.code !== 'unknown_run') throw new Error(target.refusal.message);
      return refuse(target.refusal);
    }
    const [run] = target.runs;
    try {
      const { envId } = await deps.operations.releaseRunContainer(run.id, actor);
      return { ok: true, result: { runId: run.id, envId } };
    } catch (error) {
      if (error instanceof RunActionForbiddenError) return refuse(notPermittedRefusal(error));
      if (error instanceof ReleaseContainerRefusedError)
        return refuse({ code: error.reason, message: error.message });
      throw error;
    }
  },
});

/** The release-container operation; an entry on the operator table, joined through `runOperationEntries`. */
export const runReleaseContainerEntries = { runReleaseContainer } as const;

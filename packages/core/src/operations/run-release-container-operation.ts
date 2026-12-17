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
  RunActionForbiddenError,
} from './run-authorization';
import {
  resolveRunTarget,
  runTargetByRunSchema,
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
  /** The run has not ended: its owner removes the container when it ends. */
  z.object({ code: z.literal('not_ended'), message: z.string() }),
  /** The run ran in no managed container, or it is already removed. */
  z.object({ code: z.literal('no_container'), message: z.string() }),
  /** The run's write-back never resolved, so its overlay may hold its only changes. */
  z.object({ code: z.literal('writeback_unresolved'), message: z.string() }),
  /** The removal failed again; attention keeps listing the container. */
  z.object({ code: z.literal('not_released'), message: z.string() }),
  inputInvalidRefusalSchema,
]);

export const runReleaseContainerRefusals = refusalSet({
  name: 'RunReleaseContainerRefusal',
  schema: runReleaseContainerRefusalSchema,
  kinds: {
    unknown_run: 'unknown',
    not_permitted: 'forbidden',
    not_ended: 'conflict',
    no_container: 'conflict',
    writeback_unresolved: 'conflict',
    not_released: 'conflict',
    input_invalid: 'invalid',
  },
  described: {
    unknown: 'No run has the id',
    forbidden: "The caller may not release the run's container",
    conflict:
      'The run has not ended, has no container left, has an unresolved write-back, or the removal failed again',
    invalid: 'The target is not one run id',
  },
});

const { refuse } = runReleaseContainerRefusals;
const operation = operationOver<RunReleaseContainerDeps>();

/** Retry the removal of an ended run's managed container that its teardown left behind. */
const runReleaseContainer = operation(operatorDeclarations.runReleaseContainer, {
  input: runTargetByRunSchema,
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
      'writeback_unresolved',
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

/**
 * The end-processes operation: end processes an ended run left running, the action a
 * `processes_left` attention item names. It is the implementation of its declaration in
 * `./operator-declarations`, and maps the outcome of the one engine operation that carries its
 * rules (`endRunProcesses` in `./workflow/end-processes`). It names one run and has no form for several, so no call ends
 * the leftovers of every run at once.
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
  runTargetByRunSchema,
  runTargetRefusals,
  runTargetRefusalSchemas,
  type RunTargetDeps,
} from './run-target';
import { EndProcessesRefusedError, type WorkflowOperations } from './workflow-operations';

export type RunEndProcessesDeps = RunTargetDeps & {
  operations: Pick<WorkflowOperations, 'endRunProcesses'>;
};

const [unknownRunRefusalSchema] = runTargetRefusalSchemas;

export const runEndProcessesRefusalSchema = z.discriminatedUnion('code', [
  unknownRunRefusalSchema,
  notPermittedRefusalSchema,
  z.object({ code: z.literal('not_ended'), message: z.string() }),
  z.object({ code: z.literal('none_listed'), message: z.string() }),
  z.object({ code: z.literal('not_listed'), message: z.string() }),
  z.object({ code: z.literal('unreadable'), message: z.string() }),
  inputInvalidRefusalSchema,
]);

export type RunEndProcessesRefusal = z.infer<typeof runEndProcessesRefusalSchema>;

export const runEndProcessesRefusals = refusalSet({
  name: 'RunEndProcessesRefusal',
  schema: runEndProcessesRefusalSchema,
  byCode: {
    unknown_run: runTargetRefusals.unknown_run,
    ...notPermittedRefusals,
    not_ended: {
      kind: 'conflict',
      meaning: 'The run has not ended, so its processes are its own.',
    },
    none_listed: {
      kind: 'conflict',
      meaning: 'Attention lists no process this run left.',
    },
    not_listed: {
      kind: 'conflict',
      meaning: 'A process id you gave is not one attention lists for this run. None was signalled.',
    },
    unreadable: {
      kind: 'conflict',
      meaning:
        'Archon cannot read which processes are left, so none was signalled. The message gives the cause.',
    },
  },
});

const { refuse } = runEndProcessesRefusals;
const operation = operationOver<RunEndProcessesDeps>();

/** End the processes an ended run left, or some of them. */
const runEndProcesses = operation(operatorDeclarations.runEndProcesses, {
  input: runTargetByRunSchema.extend({
    processes: z
      .array(
        // A positive id names one process: 0 or a negative one would address a group.
        z.string().regex(/^[1-9]\d{0,9}$/, 'Give a process id as attention lists it')
      )
      .min(1)
      .optional()
      .describe(
        'Only these processes, by the ids attention lists. When left out, all that Archon found for the run, also those attention does not show yet because the run ended a short time ago'
      ),
  }),
  result: z.object({
    runId: z.string(),
    /**
     * Each process and what became of it. `already_gone`: it had ended before. `changed`: it is
     * no longer the process that was listed, and was left alone. `still_running`: it could not
     * be ended; `detail` says why.
     */
    processes: z.array(
      z.object({
        pid: z.number().int(),
        outcome: z.enum(['ended', 'already_gone', 'changed', 'still_running']),
        detail: z.string().optional(),
      })
    ),
  }),
  refusals: {
    set: runEndProcessesRefusals,
    codes: ['unknown_run', 'not_permitted', 'not_ended', 'none_listed', 'not_listed', 'unreadable'],
  },
  run: async (deps, { processes, ...input }, actor) => {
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
      const ended = await deps.operations.endRunProcesses(run.id, processes?.map(Number), actor);
      return { ok: true, result: { runId: run.id, processes: ended } };
    } catch (error) {
      if (error instanceof RunActionForbiddenError) return refuse(notPermittedRefusal(error));
      if (error instanceof EndProcessesRefusedError)
        return refuse({ code: error.reason, message: error.message });
      throw error;
    }
  },
});

/** The end-processes operation; an entry on the operator table (`./operator-operations`). */
export const runEndProcessesOperationEntries = { runEndProcesses } as const;

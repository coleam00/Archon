/**
 * The steer operation: record an operator's message to a step of a running run, named by its
 * id or by its item (`./run-target`), while its agent works. It is the implementation of its
 * declaration in `./operator-declarations`, joined to the table through `./run-operations`.
 *
 * It records a request and writes to no agent itself: the process that owns the run hands the
 * message over at its next check and records what became of it
 * (`@archon/workflows/operator-message`). The request is bound to the step's live attempt, so
 * a message is refused rather than kept when nothing is there to take it.
 */
import { randomUUID } from 'node:crypto';
import { CLI_WORKFLOW_SURFACE, spellWorkflowCommand } from '@archon/workflows/deps';
import { readLiveSteps, type LiveStep } from '@archon/workflows/live-steps';
import type { OperatorMessageEventData } from '@archon/workflows/schemas/workflow-event';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import { itemAct } from './item-act';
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
  runTargetByItemSchema,
  runTargetByRunSchema,
  runTargetRefusals,
  runTargetRefusalSchemas,
  type RunTargetDeps,
} from './run-target';
import type { WorkflowOperations } from './workflow-operations';

/** What `runSteer` reads and writes, beside the run target. */
export interface RunSteerDeps extends RunTargetDeps {
  /** The engine's rule for who may act on a run, asked before the message is recorded. */
  operations: Pick<WorkflowOperations, 'assertRunActionAllowed'>;
  steering: {
    store: Pick<
      IWorkflowStore,
      'getWorkflowRun' | 'listEventsForRuns' | 'persistWorkflowEventIfRunning'
    >;
  };
}

const messageFields = {
  node: z
    .string()
    .min(1)
    .describe("The running step, by its path in the run: 'build', or 'outer.inner' inside a loop"),
  message: z.string().trim().min(1).describe('What to tell the agent'),
};

export const runSteerInputSchema = z.union(
  [
    runTargetByRunSchema.extend(messageFields),
    runTargetByItemSchema.omit({ all: true }).extend(messageFields),
  ],
  { error: 'Name one run with run, or one item with project and item, and give node and message.' }
);

export const runSteerResultSchema = z.object({
  runId: z.string(),
  workflowName: z.string(),
  node: z.string(),
  /** Names the message in the run's `operator_message` events, its outcome's included. */
  messageId: z.string(),
});
export type RunSteered = z.infer<typeof runSteerResultSchema>;

/** The run's steps whose agent can take a message now. */
const steps = z.array(z.string());

export const runSteerRefusalSchema = z.discriminatedUnion('code', [
  ...runTargetRefusalSchemas,
  notPermittedRefusalSchema,
  z.object({ code: z.literal('not_running'), message: z.string() }),
  z.object({ code: z.literal('step_not_running'), message: z.string(), steps }),
  z.object({ code: z.literal('step_takes_no_messages'), message: z.string(), steps }),
  inputInvalidRefusalSchema,
]);
export type RunSteerRefusal = z.infer<typeof runSteerRefusalSchema>;

export const runSteerRefusals = refusalSet({
  name: 'RunSteerRefusal',
  schema: runSteerRefusalSchema,
  byCode: {
    ...runTargetRefusals,
    ...notPermittedRefusals,
    not_running: {
      kind: 'conflict',
      meaning:
        'The run is not running, or it stopped before the message was recorded, so no agent can take it.',
    },
    step_not_running: {
      kind: 'conflict',
      meaning:
        'No step of this name is running: the name is unknown, the step has not started or has ended, or it waits between two attempts. steps lists the steps that can take a message now.',
    },
    step_takes_no_messages: {
      kind: 'conflict',
      meaning:
        'The step is running, but nothing in it can take a message: its provider cannot, it runs no agent, or an older Archon runs it. steps lists the steps that can take a message now.',
    },
  },
});

const { refuse } = runSteerRefusals;

type Refused<C extends RunSteerRefusal['code']> = Extract<RunSteerRefusal, { code: C }>;

function notRunning(runId: string): Refused<'not_running'> {
  return {
    code: 'not_running',
    message:
      `Run ${runId} is not running, so no agent can take a message; nothing was recorded. ` +
      `Inspect it (on the CLI: \`${spellWorkflowCommand(CLI_WORKFLOW_SURFACE, `get ${runId}`)}\`).`,
  };
}

/** Why a running step of `provider` takes no message. */
function takesNone(
  provider: string | undefined,
  why: Extract<LiveStep['messages'], { taken: false }>['why']
): string {
  switch (why) {
    case 'no_agent':
      return 'it runs no agent';
    case 'provider_unsupported':
      return `its provider ${provider ?? ''} cannot take a message while it works`;
    case 'older_archon':
      return 'the Archon that runs it does not say that it takes messages; it may be an older version';
  }
}

const operation = operationOver<RunSteerDeps>();

/**
 * Send a message to a running step's agent while it works. The message is recorded on the run,
 * and the run's owner hands it over at its next check; the run's events say whether it was.
 */
const runSteer = operation(operatorDeclarations.runSteer, {
  input: runSteerInputSchema,
  result: runSteerResultSchema,
  refusals: {
    set: runSteerRefusals,
    codes: [
      'unknown_run',
      'unknown_project',
      'project_ambiguous',
      'unknown_item',
      'item_unreadable',
      'no_run',
      'several_runs',
      'not_permitted',
      'not_running',
      'step_not_running',
      'step_takes_no_messages',
    ],
  },
  run: async (deps, input, actor, via) => {
    const target = await resolveRunTarget(deps, input, {
      applies: run => run.status === 'running',
      statePhrase: 'running',
      takesAll: false,
    });
    if (!target.ok) return refuse(target.refusal);
    const [run] = target.runs;
    try {
      await deps.operations.assertRunActionAllowed(run, actor, 'steer');
    } catch (error) {
      if (error instanceof RunActionForbiddenError) return refuse(notPermittedRefusal(error));
      throw error;
    }
    if (run.status !== 'running') return refuse(notRunning(run.id));

    const { store } = deps.steering;
    const live = await readLiveSteps(store, run.id);
    const steps = live.filter(({ messages }) => messages.taken).map(({ step }) => step);
    const canTake =
      steps.length === 0
        ? 'No step of the run can take a message now.'
        : `Steps that can take a message now: ${steps.join(', ')}.`;
    const stepNotRunning: Refused<'step_not_running'> = {
      code: 'step_not_running',
      message: `No step '${input.node}' is running in run ${run.id}; nothing was recorded. ${canTake}`,
      steps,
    };
    const step = live.find(candidate => candidate.step === input.node);
    if (step === undefined) return refuse(stepNotRunning);
    if (!step.messages.taken)
      return refuse({
        code: 'step_takes_no_messages',
        message: `Step '${step.step}' of run ${run.id} cannot take a message: ${takesNone(step.provider, step.messages.why)}. Nothing was recorded. ${canTake}`,
        steps,
      });

    const data: OperatorMessageEventData = {
      state: 'requested',
      messageId: randomUUID(),
      attemptId: step.messages.attemptId,
      text: input.message,
      ...(await itemAct(store, actor, via)),
    };
    const { persisted } = await store.persistWorkflowEventIfRunning(
      {
        workflow_run_id: run.id,
        event_type: 'operator_message',
        step_name: step.step,
        data,
      },
      { liveAttemptEventId: step.eventId }
    );
    if (!persisted)
      return refuse(
        (await store.getWorkflowRun(run.id))?.status === 'running'
          ? stepNotRunning
          : notRunning(run.id)
      );
    return {
      ok: true,
      result: {
        runId: run.id,
        workflowName: run.workflow_name,
        node: step.step,
        messageId: data.messageId,
      },
    };
  },
});

/** The steer operation; an entry on the operator table, joined through `runOperationEntries`. */
export const runSteerEntries = { runSteer } as const;

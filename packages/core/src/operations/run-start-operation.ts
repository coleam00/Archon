/**
 * The start operation: start a workflow run in a project, the one way an operator (a person in
 * the console, or their agent over HTTP or chat) starts a run. It is the implementation of its
 * declaration in `./operator-declarations`, joined to the table through `./run-operations`.
 *
 * Core writes the start as a receipt (`operatorStart`), as `runRestart` writes a restart; the
 * surface's `started` hook has its host drain it, and the drain admits, queues or refuses it
 * like every other start, then the operation reads the outcome back. Core spawns nothing.
 */
import { randomUUID } from 'node:crypto';
import { parseRunModelAssignments } from '@archon/workflows/model-validation';
import { type JsonValue, jsonValueSchema } from '@archon/workflows/output-ref';
import type { ProjectRef } from '@archon/workflows/project-ref';
import { projectLabel } from '@archon/workflows/schemas/registered-project';
import { bindingRefusalSchema } from '@archon/workflows/schemas/binding-refusal';
import {
  checkoutPrSchema,
  type ResourceStartBindingIntent,
  type SourceReceiptAcceptance,
} from '@archon/workflows/schemas/resource-start';
import { startIdSchema } from '@archon/workflows/schemas/start-id';
import { startStandingSchema } from '@archon/workflows/schemas/start-acceptance';
import type { StartOverrides } from '@archon/workflows/schemas/start-overrides';
import { givenInputNames } from '@archon/workflows/schemas/given-inputs';
import { readSubrunMetadata } from '@archon/workflows/schemas/run-metadata';
import { itemKeySchema, type WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { assertInputNames } from '@archon/workflows/workflow-inputs';
import { z } from 'zod';
import { parseWorkflowRunConfig } from '../config/run-config';
import { isConversationVisible } from '../db/conversation-visibility';
import type { Codebase } from '../schemas/codebase';
import type { AttachedFile } from '../types';
import type { WorkflowHost } from '../workflows/host-store';
import { adoptionCheckout, operatorStart, type OperatorStart } from '../workflows/operator-start';
import { resolveProjectRun } from '../workflows/run-id';
import { INLINE_RUN_CONFIG_SOURCE } from '../workflows/start-configuration';
import { recordWithFiles } from '../workflows/start-files';
import type { RecordedHostsStore } from '../workflows/trigger-host';
import { attentionStartSchema } from './attention-operations';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import {
  conversationVisibilityOf,
  notPermittedRefusal,
  notPermittedRefusalSchema,
  notPermittedRefusals,
  requireStartActor,
  RunActionForbiddenError,
  type NotPermittedRefusal,
  type RunActor,
  type StartActor,
} from './run-authorization';
import {
  projectAmbiguousRefusalSchema,
  projectTargetRefusals,
  resolveTargetProject,
  unknownProjectRefusal,
  unknownProjectRefusalSchema,
  type RunTargetDeps,
} from './run-target';
import {
  answerStart,
  startStandingOf,
  notBegunRefusalSchemas,
  startRefusedRefusals,
  notBegunRefusals,
} from './start-read-back';
import type { StartRetrierDeps } from './start-retrier';
import type { RefusedStart } from '../workflows/start-state';
import { WorkflowAdoptionError } from './workflow-adoption';
import {
  resolveRunContinuation,
  WorkflowContinuationError,
  type ResolvedRunContinuation,
} from './workflow-continuation';
import type { WorkflowOperations } from './workflow-operations';

/** An operator actor: the operator's own side, which names no user. */
type OperatorActor = Extract<RunActor, { kind: 'operator' }>;

/** What `runStart` reads and writes, beside the project lookup. */
export interface RunStartDeps extends RunTargetDeps, StartRetrierDeps {
  /** The engine's rule for who may act on a run, asked of the run a start continues. */
  operations: Pick<WorkflowOperations, 'assertRunActionAllowed'>;
  runStart: {
    store: Pick<
      IWorkflowStore,
      | 'acceptStartReceipt'
      | 'getStartReceipt'
      | 'recordAnswerOwed'
      | 'getWorkflowRun'
      | 'findWorkflowRunsByIdPrefix'
      | 'getItem'
      | 'getProjectByKey'
    > &
      RecordedHostsStore;
    codebases: Pick<WorkflowHost['records']['codebases'], 'getCodebase'>;
    isolation: Pick<WorkflowHost['records']['isolation'], 'findLatestByCodebaseAndWorkingPath'>;
    /** The conversation a start names, read to check the caller may reach it. */
    conversations: Pick<WorkflowHost['records']['conversations'], 'getConversationById'>;
    /** Whether the install has distinct users, whose web and CLI conversations are private. */
    distinctUsers(): boolean;
    /**
     * The host the start is recorded for: the install's trigger host (`installTriggerHost`),
     * which this surface's drains cover. Read only when a start is written.
     */
    hostId(): Promise<string>;
    /** How the surface starts the start it wrote, before the operation reads it back. */
    started(written: readonly SourceReceiptAcceptance[]): Promise<void>;
    /**
     * A local checkout the surface starts workflows from, as it is, instead of the project's
     * (`launch.discoveryCwd`): only the CLI's `archon workflow try` names one.
     */
    discoveryCwd?: string;
    /**
     * The files sent with the message the start is made from, which its run gets copies of. Set
     * only by the chat, and no part of the input: a path there would let a caller copy any file
     * the server can read.
     */
    files?: readonly AttachedFile[];
    /**
     * The user an operator's start runs as: the install operator user the host finds or
     * creates. A signed-in user's start runs as that user, without asking.
     */
    runAs(actor: OperatorActor): Promise<string>;
  };
}

/** The deps over `host`, starting what a start writes on host `hostId` with `started`. */
export function runStartDeps(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  surface: Pick<
    RunStartDeps['runStart'],
    'hostId' | 'started' | 'runAs' | 'discoveryCwd' | 'distinctUsers'
  >
): Pick<RunStartDeps, 'runStart'> {
  return {
    runStart: {
      store: host.deps.store,
      codebases: host.records.codebases,
      isolation: host.records.isolation,
      conversations: host.records.conversations,
      ...surface,
    },
  };
}

/** The `name=spec` rebindings of `model`, as `--model` takes them. */
function modelAssignments(model: Record<string, string>): string[] {
  return Object.entries(model).map(([name, spec]) => `${name}=${spec}`);
}

/** An input that fails `check`, as the zod issue `input_invalid` reports. */
function checked<T>(check: (value: T) => unknown) {
  return (value: T, ctx: z.RefinementCtx): void => {
    try {
      check(value);
    } catch (error) {
      ctx.addIssue({ code: 'custom', message: (error as Error).message });
    }
  };
}

/**
 * Whether the input chooses its own checkout, which a pull request's head takes the place of:
 * a start gives one or the other.
 */
export function choosesCheckout(
  input: Pick<RunStartInput, 'branch' | 'from' | 'base' | 'noWorktree' | 'container' | 'adopt'>
): boolean {
  return (
    input.branch !== undefined ||
    input.from !== undefined ||
    input.base !== undefined ||
    input.noWorktree === true ||
    input.container !== undefined ||
    input.adopt !== undefined
  );
}

export const runStartInputSchema = z
  .strictObject({
    workflow: z.string().min(1).describe('The workflow to start, by name'),
    project: z.string().min(1).describe('The project to start it in, by id, name or key'),
    item: itemKeySchema.optional().describe('The item the run is on, by its key'),
    message: z.string().optional().describe("The run's message, its $ARGUMENTS"),
    inputs: z
      .record(z.string(), jsonValueSchema)
      .superRefine(checked(inputs => assertInputNames(Object.keys(inputs))))
      .optional()
      .describe("Values for the workflow's declared inputs, by name"),
    config: z
      .record(z.string(), z.unknown())
      .superRefine(checked(raw => parseWorkflowRunConfig(raw, INLINE_RUN_CONFIG_SOURCE)))
      .optional()
      .describe('A run config layer for this run: only the settings it changes'),
    configFromRun: z
      .string()
      .min(1)
      .optional()
      .describe('Run on the config the run with this id, or id prefix, started with'),
    model: z
      .record(z.string(), z.string())
      .superRefine(checked(model => parseRunModelAssignments(modelAssignments(model))))
      .optional()
      .describe('Tiers or @aliases to rebind for this run, each to a model as provider/model'),
    branch: z
      .string()
      .min(1)
      .optional()
      .describe('Work in a worktree on this branch, reusing its checkout when one exists'),
    from: z
      .string()
      .min(1)
      .optional()
      .describe("Cut the run's worktree from this branch or commit"),
    base: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Cut the run's worktree from, and read its workflows and pack settings on, this base branch"
      ),
    noWorktree: z
      .boolean()
      .optional()
      .describe("Run in the project's checkout, without a worktree"),
    container: z
      .boolean()
      .optional()
      .describe(
        'Run a folder project in a container; false runs it on the host, whatever its config says'
      ),
    adopt: z
      .string()
      .min(1)
      .optional()
      .describe("Continue an ended run's checkout, by id or id prefix in the project"),
    supersedes: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Record the run as replacing an ended run, by id or id prefix; for the same workflow it takes over that run's inputs, except those read from the item, which are read again, and each input you give replaces that one"
      ),
    conversation: z
      .string()
      .min(1)
      .optional()
      .describe(
        "An Archon conversation, by record id, that records the run's messages, and its result card on a hosted chat platform (streaming live when a server drains it); one you cannot reach is refused"
      ),
    pullRequest: checkoutPrSchema
      .optional()
      .describe(
        "Work on this pull request's head, in a worktree of its own detached at that commit"
      ),
  })
  .superRefine((input, ctx) => {
    const refuse = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (input.config !== undefined && input.configFromRun !== undefined)
      refuse('Name a config or a run to take it from (configFromRun), not both.');
    if (input.adopt !== undefined && input.supersedes !== undefined)
      refuse('Adopt a run or supersede one, not both.');
    const checkout = (['branch', 'from', 'base'] as const).filter(key => input[key] !== undefined);
    if (input.noWorktree && checkout.length > 0)
      refuse(`${checkout.join(', ')} names a worktree, which noWorktree runs without.`);
    if (input.container && checkout.length > 0)
      refuse(`${checkout.join(', ')} names a worktree, which a container run does not use.`);
    // A pull request's head is its own checkout, cut fresh at that commit.
    if (input.pullRequest !== undefined && choosesCheckout(input))
      refuse(
        "pullRequest works in a worktree at the pull request's head; it takes no branch, from, base, noWorktree, container or adopt."
      );
    // Adoption takes the adopted run's checkout, so a checkout choice beside it would be dropped.
    if (
      input.adopt !== undefined &&
      (checkout.length > 0 || input.noWorktree || input.container !== undefined)
    )
      refuse(
        "adopt works in the adopted run's checkout; it takes no branch, from, base, noWorktree or container."
      );
  });
export type RunStartInput = z.infer<typeof runStartInputSchema>;

/**
 * Where a start asks to work, from its checkout inputs: in the project's checkout
 * (`noWorktree`), a worktree on `branch`, cut from `from` or on the base `base`, or where the
 * workflow and project decide (`default`). The drain reconciles it with the workflow's pin
 * and the project's kind (`resolveBindingIsolation`).
 */
export function startIsolation(
  input: Pick<RunStartInput, 'branch' | 'from' | 'base' | 'noWorktree'>
): ResourceStartBindingIntent['launch']['isolation'] {
  if (input.noWorktree) return { kind: 'in-place' };
  const { branch, from, base } = input;
  if (branch === undefined && from === undefined && base === undefined) return { kind: 'default' };
  return {
    kind: 'worktree',
    ...(branch === undefined ? {} : { branch }),
    ...(from === undefined ? {} : { fromBranch: from }),
    ...(base === undefined ? {} : { baseOverride: base }),
  };
}

/** A start written and read back, with where it stands. */
export const runStartResultSchema = z.object({
  receiptId: z.string(),
  workflowName: z.string(),
  ...startStandingSchema.shape,
  start: attentionStartSchema,
});
export type RunStarted = z.infer<typeof runStartResultSchema>;

export const runStartRefusalSchema = z.discriminatedUnion('code', [
  unknownProjectRefusalSchema,
  projectAmbiguousRefusalSchema,
  notPermittedRefusalSchema,
  z.object({
    code: z.literal('unknown_workflow'),
    message: z.string(),
    startId: startIdSchema,
    receiptId: z.string(),
  }),
  z.object({
    code: z.literal('missing_inputs'),
    message: z.string(),
    startId: startIdSchema,
    receiptId: z.string(),
    inputs: z.array(z.string()),
  }),
  z.object({ code: z.literal('unknown_run'), message: z.string() }),
  z.object({ code: z.literal('continuation_refused'), message: z.string() }),
  z.object({
    code: z.literal('refused'),
    message: z.string(),
    startId: startIdSchema,
    receiptId: z.string(),
    reason: z.string(),
    refusal: bindingRefusalSchema.optional(),
  }),
  ...notBegunRefusalSchemas,
  inputInvalidRefusalSchema,
]);
export type RunStartRefusal = z.infer<typeof runStartRefusalSchema>;

export const runStartRefusals = refusalSet({
  name: 'RunStartRefusal',
  schema: runStartRefusalSchema,
  byCode: {
    ...projectTargetRefusals,
    ...notPermittedRefusals,
    unknown_workflow: {
      kind: 'unknown',
      meaning:
        'The start found no workflow of this name, or its definition does not load. The message says where the start looked.',
    },
    missing_inputs: {
      kind: 'invalid',
      meaning:
        'The workflow requires inputs that got no value. inputs names them. One of them may be the input that message fills; the refusal then says how to give a message and what to write.',
    },
    unknown_run: {
      kind: 'unknown',
      meaning: "configFromRun names no run in the project, or several. Give the run's full id.",
    },
    continuation_refused: {
      kind: 'conflict',
      meaning:
        'The run that adopt or supersedes names cannot be continued by this start. The message says why.',
    },
    ...startRefusedRefusals,
    ...notBegunRefusals,
  },
});

const { refuse } = runStartRefusals;

/**
 * The user `actor`'s work runs as: a signed-in user as themselves, the operator as the user the
 * host names, and nobody for a caller nobody identified. A chat turn gets its GitHub access as
 * this user too, so it is the access a run by the same sender gets.
 */
export async function userRunAs(
  runStart: Pick<RunStartDeps['runStart'], 'runAs'>,
  actor: StartActor
): Promise<string | undefined> {
  switch (actor.kind) {
    case 'user':
      return actor.userId;
    case 'operator':
      return await runStart.runAs(actor);
    case 'unidentified':
      return undefined;
  }
}

/**
 * Who the start runs as, or why the caller may not start it: a signed-in user as themselves,
 * when they may act on the run it continues; the operator as the user the host names
 * ({@link userRunAs}). A caller nobody identified starts nothing, since a run needs a user to
 * run as.
 */
async function runAsUser(
  deps: RunStartDeps,
  actor: RunActor,
  continued: WorkflowRun | undefined
): Promise<{ ok: true; userId: string } | { ok: false; refusal: NotPermittedRefusal }> {
  // A caller who cannot be looked up throws `UserLookupFailedError`: a failure, not a refusal.
  const known = requireStartActor(actor);
  const userId = await userRunAs(deps.runStart, known);
  if (userId === undefined)
    return {
      ok: false,
      refusal: {
        code: 'not_permitted',
        message: 'A run needs a user to run as, and nobody is identified. Sign in, then start it.',
      },
    };
  if (continued !== undefined) {
    try {
      await deps.operations.assertRunActionAllowed(continued, known, 'restart');
    } catch (error) {
      if (error instanceof RunActionForbiddenError)
        return { ok: false, refusal: notPermittedRefusal(error) };
      throw error;
    }
  }
  return { ok: true, userId };
}

/**
 * The inputs a start takes over from the run it supersedes: those that run was given
 * (`givenInputNames`), with their types.
 */
export function takenOverInputs(metadata: WorkflowRun['metadata']): Record<string, JsonValue> {
  const { inputs = {} } = readSubrunMetadata(metadata);
  const given = givenInputNames(metadata);
  if (given === undefined) return inputs;
  return Object.fromEntries(Object.entries(inputs).filter(([name]) => given.includes(name)));
}

/**
 * The start's own choices that ride beside its intent (`startOverrides`). Superseding a run of
 * the same workflow takes over its inputs: another workflow declares its own, and an adoption
 * takes none.
 */
function overridesOf(
  input: RunStartInput,
  declared: ResolvedRunContinuation | undefined,
  configFromRun: WorkflowRun | undefined
): StartOverrides {
  const takesOver =
    declared?.stamp.mode === 'supersede' && declared.run.workflow_name === input.workflow;
  return {
    message: input.message ?? '',
    ...(takesOver ? { takenOverInputs: takenOverInputs(declared.run.metadata) } : {}),
    ...(declared === undefined
      ? {}
      : { continuation: { runId: declared.run.id, mode: declared.stamp.mode } }),
    ...(input.config === undefined ? {} : { configLayer: input.config }),
    ...(configFromRun === undefined ? {} : { configFromRun: { runId: configFromRun.id } }),
    ...(input.model === undefined
      ? {}
      : { models: parseRunModelAssignments(modelAssignments(input.model)) }),
    ...(input.conversation === undefined ? {} : { conversation: input.conversation }),
    ...(input.container === undefined ? {} : { container: input.container }),
  };
}

/** An adoption `resolveWorkflowAdoption` refused, as the reason the start is refused. */
function adoptionRefused(error: unknown): { refused: string } {
  if (error instanceof WorkflowAdoptionError) return { refused: error.message };
  throw error;
}

/**
 * The item the start is on: the one it names, else the item of the run it continues, so a fix
 * round or a rerun stays on its item, as a run created continuing another does. An item
 * belongs to one project, so continuing a run on another project's item names its own.
 */
async function startItem(
  store: RunStartDeps['runStart']['store'],
  named: string | undefined,
  continued: WorkflowRun | undefined,
  project: ProjectRef
): Promise<{ ok: true; key: string | undefined } | { ok: false; message: string }> {
  if (named !== undefined || continued?.item_id == null) return { ok: true, key: named };
  const item = await store.getItem(continued.item_id);
  if (item === null) return { ok: true, key: undefined };
  if (item.projectKey !== project.key) {
    const itemProject = await store.getProjectByKey(item.projectKey);
    return {
      ok: false,
      message: `Run ${continued.id} is on item '${item.key}' in project '${projectLabel(item.projectKey, itemProject)}', but this start runs in project '${project.name}'. An item belongs to one project, so name the start's own item.`,
    };
  }
  return { ok: true, key: item.key };
}

type Refusal = Extract<
  RunStartRefusal,
  { code: Exclude<RunStartRefusal['code'], 'input_invalid'> }
>;
type Resolved<T> = { ok: true; value: T } | { ok: false; refusal: Refusal };

/**
 * Where an adoption works, or the lane the checkout inputs ask for: adoption continues the
 * adopted run's checkout (`adoptionCheckout`), so the input refuses checkout choices beside it.
 * A pull request rides beside the lane as `checkoutPr`, which preparation's `pr_head` lane
 * takes over the requested one.
 */
async function startLane(
  runStart: RunStartDeps['runStart'],
  input: RunStartInput,
  declared: ResolvedRunContinuation | undefined,
  codebase: Codebase
): Promise<Resolved<Pick<OperatorStart, 'isolation' | 'checkoutFrom' | 'checkoutPr'>>> {
  if (declared?.stamp.mode !== 'adopt')
    return {
      ok: true,
      value: {
        isolation: startIsolation(input),
        checkoutFrom: undefined,
        checkoutPr: input.pullRequest,
      },
    };
  const adopted = await adoptionCheckout(runStart, declared.run, codebase).catch(adoptionRefused);
  if ('refused' in adopted)
    return { ok: false, refusal: { code: 'continuation_refused', message: adopted.refused } };
  return { ok: true, value: { checkoutFrom: undefined, checkoutPr: undefined, ...adopted } };
}

/** The run `configFromRun` names in the project, by full id or prefix, when it names one. */
async function configRun(
  store: RunStartDeps['runStart']['store'],
  reference: string | undefined,
  codebaseId: string
): Promise<Resolved<WorkflowRun | undefined>> {
  if (reference === undefined) return { ok: true, value: undefined };
  const found = await resolveProjectRun(store, reference, codebaseId);
  if (found.kind !== 'found')
    return { ok: false, refusal: { code: 'unknown_run', message: found.message } };
  return { ok: true, value: found.run };
}

/**
 * The conversation a start names, when the caller may reach it; the run records it and streams
 * there. A missing and an unreachable conversation are refused alike, as on every conversation
 * route: an id is guessable, so the refusal must not say that it exists.
 */
async function startConversation(
  runStart: RunStartDeps['runStart'],
  named: string | undefined,
  actor: RunActor
): Promise<Resolved<undefined>> {
  if (named === undefined) return { ok: true, value: undefined };
  const visibility = conversationVisibilityOf(actor, runStart.distinctUsers());
  const conversation = visibility && (await runStart.conversations.getConversationById(named));
  if (conversation && isConversationVisible(conversation, visibility))
    return { ok: true, value: undefined };
  return {
    ok: false,
    refusal: {
      code: 'not_permitted',
      message: `No conversation you can reach has the record id '${named}'. Name the conversation by its record id: the \`id\` that GET /api/conversations lists, not its platform conversation id.`,
    },
  };
}

/**
 * What the start records, once its project, continuation, caller, conversation, item, config
 * run and lane are resolved; or the refusal of the first that is not. Nothing is written
 * before it.
 */
async function resolveStart(
  deps: RunStartDeps,
  input: RunStartInput,
  actor: RunActor
): Promise<Resolved<{ start: OperatorStart; codebase: Codebase; projectName: string }>> {
  const { runStart } = deps;
  const target = await resolveTargetProject(deps.runTargets.codebases, input.project);
  if (!target.ok) return target;
  const codebase = await runStart.codebases.getCodebase(target.project.codebaseId);
  // Removed since the lookup above: refused as a project that names nothing.
  if (codebase === null) return { ok: false, refusal: unknownProjectRefusal(input.project) };
  let declared: ResolvedRunContinuation | undefined;
  try {
    declared = await resolveRunContinuation({
      store: runStart.store,
      adoptRunId: input.adopt,
      supersedesRunId: input.supersedes,
      codebaseId: codebase.id,
    });
  } catch (error) {
    if (!(error instanceof WorkflowContinuationError)) throw error;
    return { ok: false, refusal: { code: 'continuation_refused', message: error.message } };
  }
  const runAs = await runAsUser(deps, actor, declared?.run);
  if (!runAs.ok) return runAs;
  const conversation = await startConversation(runStart, input.conversation, actor);
  if (!conversation.ok) return conversation;
  const item = await startItem(runStart.store, input.item, declared?.run, target.project);
  if (!item.ok)
    return { ok: false, refusal: { code: 'continuation_refused', message: item.message } };
  const fromRun = await configRun(runStart.store, input.configFromRun, codebase.id);
  if (!fromRun.ok) return fromRun;
  const lane = await startLane(runStart, input, declared, codebase);
  if (!lane.ok) return lane;
  const start: OperatorStart = {
    startId: randomUUID(),
    hostId: await runStart.hostId(),
    runAsUserId: runAs.userId,
    cwd: codebase.default_cwd,
    discoveryCwd: runStart.discoveryCwd,
    workflowName: input.workflow,
    inputs: input.inputs ?? {},
    ...lane.value,
    itemKey: item.key,
    startOverrides: overridesOf(input, declared, fromRun.value),
  };
  return { ok: true, value: { start, codebase, projectName: target.project.name } };
}

/**
 * The refusal a written start's recorded refusal reads as: an unknown workflow and missing
 * inputs by their typed reasons, anything else as `refused` with its cause. A start from a
 * workflow source (`discoveryCwd`) misses the workflow in that source, which the problem
 * names, so it is not sent to the project's workflow list. A project's start reads its
 * definitions from the base branch with the checkout's uncommitted files on top, which the
 * workflow list does not, so the refusal says so: a workflow committed only on the checkout's
 * branch is listed there and still not started.
 */
function refusalOfStart(
  workflow: string,
  { projectName, discoveryCwd }: { projectName: string; discoveryCwd: string | undefined },
  recorded: { startId: string | null; receiptId: string },
  { reason, refusal }: RefusedStart
): Refusal {
  if (refusal?.reason === 'workflow_unknown')
    return {
      code: 'unknown_workflow',
      message:
        discoveryCwd === undefined
          ? `Project ${projectName} cannot start it: ${refusal.problem ?? reason}. A start reads workflows from the project's base branch as fetched, with the checkout's uncommitted files on top, so a workflow committed only on another branch is not seen: land it on the base branch, or leave it uncommitted while you try it. The project's workflow list (on the CLI: \`archon workflow list\`) reads the checkout as it is.`
          : `The workflow source cannot start it: ${refusal.problem ?? reason}`,
      ...recorded,
    };
  if (refusal?.reason === 'inputs_missing')
    return {
      code: 'missing_inputs',
      message: refusal.problem ?? reason,
      ...recorded,
      inputs: refusal.inputs ?? [],
    };
  return {
    code: 'refused',
    // The cause comes last, so nothing is appended to text that may end in its own period.
    message: `The start of workflow '${workflow}' was refused. Fix the cause, then start it again with ${operatorDeclarations.runStart.name} and the same input (on the CLI: \`archon ${operatorDeclarations.runStart.cli.command.join(' ')}\` with the same flags). The cause: ${reason}`,
    ...recorded,
    reason,
    ...(refusal === undefined ? {} : { refusal }),
  };
}

const operation = operationOver<RunStartDeps>();

/**
 * Start a workflow run in a project. The start is recorded as a receipt for this surface's
 * host, whose drain admits, queues or refuses it like any other start: checkout, capacity,
 * holds and access.
 */
const runStart = operation(operatorDeclarations.runStart, {
  input: runStartInputSchema,
  result: runStartResultSchema,
  refusals: {
    set: runStartRefusals,
    codes: [
      'unknown_project',
      'project_ambiguous',
      'not_permitted',
      'unknown_workflow',
      'missing_inputs',
      'unknown_run',
      'continuation_refused',
      'refused',
      'start_unreadable',
      'start_not_prepared',
    ],
  },
  run: async (deps, input, actor) => {
    const resolved = await resolveStart(deps, input, actor);
    if (!resolved.ok) return refuse(resolved.refusal);
    const { start, codebase, projectName } = resolved.value;
    const { store, codebases, files = [] } = deps.runStart;
    const acceptance = await recordWithFiles(
      { store: codebases },
      codebase,
      start.startId,
      files,
      async recorded => {
        const startOverrides = { ...start.startOverrides, ...(recorded && { files: recorded }) };
        const written = operatorStart({ ...start, startOverrides });
        await store.acceptStartReceipt(written);
        return written;
      }
    );
    const receiptId = acceptance.receipt.id;
    await deps.runStart.started([acceptance]);
    const read = await answerStart(deps, store, receiptId, acceptance);
    if ('notBegun' in read) return refuse(read.notBegun);
    if (read.refused !== undefined)
      return refuse(
        refusalOfStart(
          input.workflow,
          { projectName, discoveryCwd: start.discoveryCwd },
          { startId: read.startId, receiptId },
          read.refused
        )
      );
    return {
      ok: true,
      result: {
        receiptId,
        workflowName: input.workflow,
        ...startStandingOf(read.inspected),
        start: read.start,
      },
    };
  },
});

/** The start operation; an entry on the operator table, joined through `runOperationEntries`. */
export const runStartEntries = { runStart } as const;

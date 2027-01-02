/**
 * The persisted wait a paused run sits at (`metadata.wait`): time, event, quota and
 * attention waits owned by a node or a loop body, a node's wait on its sub-runs,
 * and the readers that answer what an attention wait accepts.
 */
import { STORED_LOOP_KIND } from '@archon/paths/stored-loop-kind';
import { z } from 'zod';
import {
  APPROVAL_ATTENTION_OPTIONS,
  EXPIRED_ATTENTION_DECISION,
  OTHER_ATTENTION_OPTION,
  attentionFormSchema,
  attentionLabelsSchema,
  attentionOptionSchema,
  attentionRecommendationSchema,
  type AttentionForm,
  type AttentionLabels,
  type AttentionOption,
} from './wait-node';
import { questionArtifactSchema } from './artifact-pointer';
import { ENGINE_RECORD_SURFACE, recordSurfaceSchema } from './record-surface';
import { pauseContextsAreHistory } from './pause-cause';
import type { WorkflowRun } from './workflow-run';

// Optional only for waits persisted before occurrence IDs were introduced.
const workflowWaitDeadlineOccurrenceFields = {
  pauseId: z.string().min(1).optional(),
};

const workflowWaitTimeFields = {
  ...workflowWaitDeadlineOccurrenceFields,
  kind: z.literal('time'),
  waitingSince: z.string().datetime(),
  resumeAt: z.string().datetime(),
} as const;
const workflowWaitEventFields = {
  ...workflowWaitDeadlineOccurrenceFields,
  kind: z.literal('event'),
  waitingSince: z.string().datetime(),
  resumeAt: z.string().datetime(),
  event: z.string().trim().min(1),
  signaledAt: z.string().datetime().optional(),
  payload: z.unknown().optional(),
} as const;
/**
 * A run whose failed nodes all hit a provider usage limit with a reported reset, or a rate
 * limit that outlasted its retries, waits until the latest of their deadlines
 * (`usageLimitWait` in the DAG executor). The resume claim clears it, and the nodes run
 * again; a repeat limit pauses on a new wait.
 */
const workflowWaitQuotaFields = {
  pauseId: z.string().min(1),
  kind: z.literal('quota'),
  waitingSince: z.string().datetime(),
  resumeAt: z.string().datetime(),
} as const;
const textAnswerFields = { text: z.string() };
const decisionAnswerFields = { decision: z.string().min(1), text: z.string() };
const decisionsAnswerFields = { decisions: z.array(z.string().min(1)).min(1), text: z.string() };

/**
 * The answer an attention wait received, as the next node reads it. Its shape is the
 * wait's form's output contract (`ATTENTION_OUTPUT_FORMATS`). Strict: what this binary
 * writes must stay readable by a binary whose reader is strict.
 */
export const attentionAnswerSchema = z.union([
  z.strictObject(textAnswerFields),
  z.strictObject(decisionAnswerFields),
  z.strictObject(decisionsAnswerFields),
]);
export type AttentionAnswer = z.infer<typeof attentionAnswerSchema>;

/**
 * A stored answer as a reader reads it: keys a newer binary added are dropped and the known
 * ones kept. Most specific first, since a stripping variant matches any superset of its
 * keys: `{decision, text, extra}` would otherwise read as `{text}` and lose its decision.
 */
export const storedAttentionAnswerSchema = z.union([
  z.object(decisionsAnswerFields),
  z.object(decisionAnswerFields),
  z.object(textAnswerFields),
]);

/** The rule an operator's name is held to, whether it comes from `--as` or an operator token's name. */
export const declaredAnswererNameSchema = z
  .string()
  .regex(/^\S(?:[^\r\n]{0,62}\S)?$/u, 'must be 1 to 64 characters on one line');

const declaredAnswererFields = {
  declared: declaredAnswererNameSchema.describe(
    "The operator's name: the name of the operator token the request was made with; else the name the caller gave for itself (on the CLI: `--as`); else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it."
  ),
};
const userAnswererFields = {
  userId: z
    .string()
    .min(1)
    .describe(
      'The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender.'
    ),
};

/**
 * Who answered, claimed or acted, as far as the engine knows. The field descriptions are the
 * one definition of what each variant means; every other description points here. Strict
 * for what this binary writes; readers of a stored answerer use
 * `storedAttentionAnswererSchema`.
 */
export const attentionAnswererSchema = z.union([
  z.strictObject(declaredAnswererFields),
  z.strictObject(userAnswererFields),
]);
export type AttentionAnswerer = z.infer<typeof attentionAnswererSchema>;

/**
 * A stored answerer as a reader reads it: keys a newer binary added are dropped. A row
 * carrying both names reads as declared.
 */
export const storedAttentionAnswererSchema = z.union([
  z.object(declaredAnswererFields),
  z.object(userAnswererFields),
]);

/**
 * How an operator answerer's name was established. It is recorded beside the answerer,
 * never inside it: a binary from before it reads the answerer with a strict union.
 */
export const attentionAnswererProofSchema = z
  .enum(['token', 'declared'])
  .describe(
    "`token`: the request carried an operator token and the name is that token's name. `declared`: the caller gave the name for itself (on the CLI: `--as`), or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it."
  );
export type AttentionAnswererProof = z.infer<typeof attentionAnswererProofSchema>;

/**
 * The run and node an answer was given from, as reported by the run's environment and
 * NOT verified. No flag or request field sets it: the surface reads the identity the
 * engine put in the node's environment, which a node process can rewrite or clear. It is
 * attribution, never proof: no approval or permission rule may treat it as one. It is
 * recorded on the `wait_answered` event only. A binary from before it reads the stored
 * wait's top-level keys tolerantly (`readWorkflowWaitContext` drops the ones it does not
 * know) but every object nested in the wait strictly, so a new field goes at the top level
 * of the wait or beside the answerer, never inside a nested object.
 */
export const attentionAnsweringRunSchema = z.object({
  runId: z.string().min(1),
  nodePath: z.string().min(1),
});
export type AttentionAnsweringRun = z.infer<typeof attentionAnsweringRunSchema>;

/**
 * An attention wait an older version paused before answers existed has only
 * `waitingSince` and `message`, with no `pauseId`: this build does not continue it, and
 * `runAttention` reports it for the operator to abandon. A newer
 * wait carries its occurrence, its form, resolved options and recommendation, and once
 * answered, the answer with the surface it came through, when, and who answered when
 * that is known (`attentionAnswererSchema`) and how its name was established
 * (`attentionAnswererProofSchema`). `labels` holds the
 * node's resolved labels merged with every label write since, and `revision` counts those
 * writes from 1; a wait without them has no labels and is at revision 1. `other` marks a
 * wait whose last option is the reserved `OTHER_ATTENTION_OPTION`. `artifacts` are the files
 * it names, as the pause found them. `deadlineAt` is when a
 * question with a deadline expires. It is a key of its own because a binary from before it
 * drops an unknown top-level key, but cannot read an attention wait that has `resumeAt`.
 */
const workflowWaitAttentionFields = {
  kind: z.literal('attention'),
  waitingSince: z.string().datetime(),
  message: z.string().trim().min(1),
  pauseId: z.string().min(1).optional(),
  form: attentionFormSchema.optional(),
  options: z.array(attentionOptionSchema).optional(),
  other: z.literal(true).optional(),
  recommendation: attentionRecommendationSchema.optional(),
  artifacts: z.array(questionArtifactSchema).optional(),
  deadlineAt: z.string().datetime().optional(),
  answer: attentionAnswerSchema.optional(),
  answeredVia: recordSurfaceSchema.optional(),
  answeredBy: attentionAnswererSchema.optional(),
  answeredByProof: attentionAnswererProofSchema.optional(),
  answeredAt: z.string().datetime().optional(),
  labels: attentionLabelsSchema.optional(),
  revision: z.number().int().positive().optional(),
  loopQuestionReferences: z.record(z.string(), z.string()).optional(),
  reaskedFrom: z.string().min(1).optional(), // occurrence whose answer was discarded as stale
  // A resume that does steps again leaves the question open (`resumeTransition`); gone once it pauses.
  staysOpen: z.literal(true).optional(),
} as const;
/**
 * A `workflow:` node whose sub-run is unfinished, or a `fan_out` node holding unfinished
 * children, waits on those children. Nobody answers it: each child is its own run and
 * attention item, and the parent continues by itself once they release it
 * (`readChildBlock`, `isChildBlockReleased`). `unspawnedItems` counts fan-out items with
 * no child yet because the `max_parallel` window is full. Always node-owned: the node is
 * the execution step (a loop body's sub-run node is addressed by its step name).
 */
const workflowWaitChildrenFields = {
  kind: z.literal('children'),
  pauseId: z.string().min(1),
  waitingSince: z.string().datetime(),
  childRunIds: z.array(z.string().min(1)).min(1),
  unspawnedItems: z.number().int().min(0).optional(),
} as const;
const workflowWaitNodeOwnerFields = {
  owner: z.literal('node'),
  nodeId: z.string().min(1),
} as const;
/** One session a named-resume session descends from: the handle key it started under. */
export const sessionLineageEntrySchema = z.object({
  key: z.string().min(1),
  sessionId: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1).optional(),
});
export type SessionLineageEntry = z.infer<typeof sessionLineageEntrySchema>;

export const sessionCursorSchema = z.object({
  sessionId: z.string().min(1),
  provider: z.string().min(1),
  // The model the session ran on, when it resolved one. A `context: same` node does not
  // continue a session from another model. Absent in metadata written by older binaries.
  model: z.string().min(1).optional(),
  // The turn the session ended on when its node completed. A later fork names it, so turns
  // another node added since stay out. Absent when the provider reports no turns.
  turnId: z.string().min(1).optional(),
  // The sessions a named-resume session started from, oldest first (#6470). Nodes that
  // continued one session in place repeat its id, one entry per node. Nothing branches
  // between those entries (`isOnlyConsumer`), so a shared id is still a real shared turn.
  // Absent for other sessions and in metadata written by older binaries.
  lineage: z.array(sessionLineageEntrySchema).optional(),
  // Sessions of parallel resumer branches this session's chain joined and gave up, as the
  // top-level rule gives them up at a join: a loop never exports them past it.
  resolves: z.array(z.string().min(1)).optional(),
});
export type SessionCursor = z.infer<typeof sessionCursorSchema>;
/** What a named-resume turn records about its session beyond the session itself. */
export const namedSessionRecordSchema = sessionCursorSchema
  .pick({ lineage: true, resolves: true })
  .required({ lineage: true });
export type NamedSessionRecord = z.infer<typeof namedSessionRecordSchema>;
export const bodySessionCursorsSchema = z.record(z.string().min(1), sessionCursorSchema);

export const bodySessionCursorAncestrySchema = z.record(
  z.string().min(1),
  bodySessionCursorsSchema
);
export type BodySessionCursorAncestry = z.infer<typeof bodySessionCursorAncestrySchema>;

const workflowWaitLoopOwnerFields = {
  owner: z.literal(STORED_LOOP_KIND),
  nodeId: z.string().min(1),
  bodyWaitId: z.string().min(1),
  iteration: z.number().int().positive(),
  sessionId: z.string().nullable(),
  sessionProvider: z.string().nullable(),
  bodySessionCursors: bodySessionCursorsSchema.optional(),
  bodySessionCursorAncestry: bodySessionCursorAncestrySchema.optional(),
} as const;

/** The wait variants, with the attention wait's fields given, so readers and writers share one key set. */
function workflowWaitUnion<const Attention extends z.ZodRawShape>(attention: Attention) {
  return z.union([
    z.strictObject({ ...workflowWaitNodeOwnerFields, ...workflowWaitTimeFields }),
    z.strictObject({ ...workflowWaitNodeOwnerFields, ...workflowWaitEventFields }),
    z.strictObject({ ...workflowWaitNodeOwnerFields, ...attention }),
    z.strictObject({ ...workflowWaitNodeOwnerFields, ...workflowWaitQuotaFields }),
    z.strictObject({ ...workflowWaitNodeOwnerFields, ...workflowWaitChildrenFields }),
    z.strictObject({ ...workflowWaitLoopOwnerFields, ...workflowWaitTimeFields }),
    z.strictObject({ ...workflowWaitLoopOwnerFields, ...workflowWaitEventFields }),
    z.strictObject({ ...workflowWaitLoopOwnerFields, ...attention }),
  ]);
}

/**
 * Persisted reason a run is waiting outside its current execution.
 * Loop-owned cursors carry their complete owner path in the initial pause write;
 * there is no externally visible body-owned intermediate state. Strict, nested objects
 * included: a binary from before a nested key reads it strictly, so this one never writes one.
 */
export const workflowWaitContextSchema = workflowWaitUnion(workflowWaitAttentionFields);
export type WorkflowWaitContext = z.infer<typeof workflowWaitContextSchema>;
export type WorkflowAttentionWaitContext = Extract<WorkflowWaitContext, { kind: 'attention' }>;
export type WorkflowEventWaitContext = Extract<WorkflowWaitContext, { kind: 'event' }>;
export type WorkflowUsageLimitWaitContext = Extract<WorkflowWaitContext, { kind: 'quota' }>;
export type WorkflowChildrenWaitContext = Extract<WorkflowWaitContext, { kind: 'children' }>;
/** Every wait but a children wait: the waits a `wait:` node holds and consumes. */
export type WorkflowNodeWaitContext = Exclude<WorkflowWaitContext, WorkflowChildrenWaitContext>;

export function validateWorkflowWaitMetadata(metadata: Record<string, unknown> | undefined): void {
  if (metadata && Object.hasOwn(metadata, 'wait')) workflowWaitContextSchema.parse(metadata.wait);
}

const workflowWaitContextKeys = new Set(
  workflowWaitContextSchema.options.flatMap(branch => Object.keys(branch.shape))
);

/**
 * The wait as a reader reads it: the objects nested in an attention wait drop keys a newer
 * binary added and keep the known ones. Top-level keys stay strict here, filtered by
 * `readWorkflowWaitContext`, so a known key on the wrong kind or owner still fails.
 */
const storedWorkflowWaitContextSchema = workflowWaitUnion({
  ...workflowWaitAttentionFields,
  options: z.array(z.object(attentionOptionSchema.shape)).optional(),
  recommendation: z.object(attentionRecommendationSchema.shape).optional(),
  answer: storedAttentionAnswerSchema.optional(),
  answeredBy: storedAttentionAnswererSchema.optional(),
  // A proof a newer binary names reads as not said rather than failing the whole wait.
  answeredByProof: attentionAnswererProofSchema.optional().catch(undefined),
});

/** Read known wait fields without relaxing the strict contract used by writers. */
export function readWorkflowWaitContext(value: unknown): WorkflowWaitContext | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  // Keep keys from every variant so known fields on the wrong kind or owner still fail.
  const known = Object.fromEntries(
    Object.entries(value).filter(([key]) => workflowWaitContextKeys.has(key))
  );
  const parsed = storedWorkflowWaitContextSchema.safeParse(known);
  return parsed.success ? parsed.data : undefined;
}

export function isWorkflowWaitContext(value: unknown): value is WorkflowWaitContext {
  return readWorkflowWaitContext(value) !== undefined;
}

export function workflowWaitStepName(wait: WorkflowWaitContext): string {
  return wait.owner === STORED_LOOP_KIND ? `${wait.nodeId}.${wait.bodyWaitId}` : wait.nodeId;
}

/**
 * The wait a paused run sits at, or undefined when it sits at none: what its row records no longer
 * describes the pause once an operator paused the run or asked it to stop (`pauseContextsAreHistory`).
 */
export function pausedWait(run: {
  status: WorkflowRun['status'];
  metadata: Record<string, unknown>;
}): WorkflowWaitContext | undefined {
  if (run.status !== 'paused' || pauseContextsAreHistory(run)) return undefined;
  return readWorkflowWaitContext(run.metadata.wait);
}

/** The attention wait a paused run sits at, answered or not, if it sits at one. */
export function pausedAttentionWait(
  run: Pick<WorkflowRun, 'status' | 'metadata'>
): WorkflowAttentionWaitContext | undefined {
  const wait = pausedWait(run);
  return wait?.kind === 'attention' ? wait : undefined;
}

/** The event wait a paused run sits at, signaled or not, if it sits at one. */
export function pausedEventWait(
  run: Pick<WorkflowRun, 'status' | 'metadata'>
): WorkflowEventWaitContext | undefined {
  const wait = pausedWait(run);
  return wait?.kind === 'event' ? wait : undefined;
}

/** The usage-limit wait a paused run sits at, if it sits at one. */
export function pausedUsageLimitWait(
  run: Pick<WorkflowRun, 'status' | 'metadata'>
): WorkflowUsageLimitWaitContext | undefined {
  const wait = pausedWait(run);
  return wait?.kind === 'quota' ? wait : undefined;
}

/** The form and literal options an attention wait declares, paused or authored. */
type AttentionDeclaration = { form?: AttentionForm; options?: readonly AttentionOption[] };

/** The form an attention wait is answered in; a wait from before forms is a message. */
export function attentionForm(wait: AttentionDeclaration): AttentionForm {
  return wait.form ?? 'message';
}

/** The ids an attention wait's answer may choose from: none for a message. */
export function attentionOptions(wait: AttentionDeclaration): readonly AttentionOption[] {
  switch (attentionForm(wait)) {
    case 'message':
      return [];
    case 'approval':
      return APPROVAL_ATTENTION_OPTIONS;
    case 'select':
    case 'multi_select':
      return wait.options ?? [];
  }
}

/**
 * Why choosing `choose` does not answer a wait in `form` that declares the option ids
 * `declared`, or undefined when it does: a message takes only text; approval and select
 * take exactly one declared option; multi_select takes one or more distinct declared
 * options.
 */
function attentionChoiceProblem(
  form: AttentionForm,
  declared: readonly string[],
  choose: readonly string[]
): string | undefined {
  if (form === 'message') return choose.length > 0 ? 'takes only text, not an option.' : undefined;
  const undeclared = choose.filter(id => !declared.includes(id));
  if (undeclared.length > 0)
    return `does not declare option '${undeclared.join("', '")}'. Declared options: ${declared.join(', ')}.`;
  if (form === 'multi_select') {
    if (choose.length === 0) return 'needs at least one option.';
    if (new Set(choose).size !== choose.length) return 'takes each option at most once.';
    return undefined;
  }
  return choose.length === 1
    ? undefined
    : `takes exactly one option. Declared options: ${declared.join(', ')}.`;
}

/**
 * Why an answer to a message wait is refused, or undefined when it is not:
 * a message wait cannot be answered with blank text.
 */
function messageTextProblem(form: AttentionForm, text: string): string | undefined {
  return form === 'message' && text.trim() === '' ? 'needs text.' : undefined;
}

/**
 * Why an answer choosing the reserved `other` option is refused, or undefined when it is
 * not: on a wait declared with `other: true`, that choice must carry text.
 */
function otherTextProblem(
  other: boolean | undefined,
  choose: readonly string[],
  text: string
): string | undefined {
  return other === true && choose.includes(OTHER_ATTENTION_OPTION.id) && text.trim() === ''
    ? `needs text with option '${OTHER_ATTENTION_OPTION.id}': say what to do instead.`
    : undefined;
}

/**
 * Why `answer` does not answer `wait`, or undefined when it does. Every answer surface,
 * and a dry run's authored answer, holds this one rule.
 */
export function attentionAnswerProblem(
  wait: AttentionDeclaration & { other?: boolean },
  answer: { choose: readonly string[]; text: string }
): string | undefined {
  const form = attentionForm(wait);
  const declared = attentionOptions(wait).map(option => option.id);
  return (
    attentionChoiceProblem(form, declared, answer.choose) ??
    messageTextProblem(form, answer.text) ??
    otherTextProblem(wait.other, answer.choose, answer.text)
  );
}

/** What the engine answers a question nobody answered before its deadline. */
export const EXPIRED_ATTENTION_ANSWER = {
  decision: EXPIRED_ATTENTION_DECISION,
  text: '',
} as const satisfies AttentionAnswer;

/**
 * Whether an answer is the engine's expiry of a question whose deadline passed, not an
 * operator's. Both fields decide: a question without a deadline may offer an option of its
 * own named `expired`.
 */
export function isAttentionExpiry(record: {
  answer?: AttentionAnswer | null;
  answeredVia?: string | null;
}): boolean {
  const { answer, answeredVia } = record;
  return (
    answeredVia === ENGINE_RECORD_SURFACE &&
    answer != null &&
    'decision' in answer &&
    answer.decision === EXPIRED_ATTENTION_DECISION
  );
}

/** An attention wait's current labels. */
export function attentionLabels(wait: WorkflowAttentionWaitContext): AttentionLabels {
  return wait.labels ?? {};
}

/** How many label writes an attention wait has seen, counting from 1. */
export function attentionRevision(wait: WorkflowAttentionWaitContext): number {
  return wait.revision ?? 1;
}

export const scheduledWorkflowResumeSchema = z
  .object({
    reason: z.literal('quota'),
    resumeAt: z.string().datetime(),
    deadlineAt: z.string().datetime(),
    attempt: z.number().int().positive(),
    maxAttempts: z.number().int().positive(),
    triggeredAt: z.string().datetime().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.attempt > value.maxAttempts) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['attempt'],
        message: 'quota continuation attempt cannot exceed maxAttempts',
      });
    }
    if (Date.parse(value.resumeAt) > Date.parse(value.deadlineAt)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['resumeAt'],
        message: 'quota continuation resumeAt cannot exceed deadlineAt',
      });
    }
  });
export type ScheduledWorkflowResume = z.infer<typeof scheduledWorkflowResumeSchema>;

export function isScheduledWorkflowResume(value: unknown): value is ScheduledWorkflowResume {
  return scheduledWorkflowResumeSchema.safeParse(value).success;
}

/**
 * The quota schedule a failed run still waits on: valid and not yet triggered, so a wake pass
 * resumes the run once `resumeAt` passes. Undefined for any other run.
 */
export function pendingScheduledResume(
  run: Pick<WorkflowRun, 'status' | 'metadata'>
): ScheduledWorkflowResume | undefined {
  const scheduled = run.metadata.scheduled_resume;
  return run.status === 'failed' &&
    isScheduledWorkflowResume(scheduled) &&
    scheduled.triggeredAt === undefined
    ? scheduled
    : undefined;
}

export type WorkflowDeadlineWaitContext = Extract<WorkflowWaitContext, { resumeAt: string }>;

/**
 * The validated deadline-bearing wait for a paused run, if it has one. An event wait an
 * older version recorded without a `pauseId` is not one: nothing continues it on its
 * deadline, and `runAttention` reports it for the operator. A time wait without one
 * still continues, since nothing selects it.
 */
export function pendingWorkflowWaitDeadline(
  run: Pick<WorkflowRun, 'status' | 'metadata'>
): WorkflowDeadlineWaitContext | undefined {
  const wait = pausedWait(run);
  if (wait === undefined || !('resumeAt' in wait)) return undefined;
  return wait.kind === 'event' && wait.pauseId === undefined ? undefined : wait;
}

/**
 * Whether a deadline-bearing wait is ready to continue: its deadline passed, or its event
 * was signaled (a signal leaves `resumeAt` in the future). The SQL continuation listing
 * restates this for time and event waits and passes every usage-limit wait to its typed
 * filter, which applies this and the release rule (`releasedUsageLimitRuns`); the store
 * conformance suite pins the two together.
 */
export function workflowWaitDue(
  wait: Pick<WorkflowDeadlineWaitContext, 'kind' | 'resumeAt'> & { signaledAt?: string },
  now: number
): boolean {
  return (
    Date.parse(wait.resumeAt) <= now || (wait.kind === 'event' && wait.signaledAt !== undefined)
  );
}

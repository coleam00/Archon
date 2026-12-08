import { CONTINUATION_MODES, type ContinuationMode } from '@archon/workflows/schemas/workflow-run';
import {
  type ResolvedRunContinuation,
  resolveRunContinuation,
  WorkflowContinuationError,
} from '@archon/core/operations/workflow-continuation';
import { unlink } from 'fs/promises';
import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { AttachedFile, Conversation, HandleMessageContext, StartActor } from '@archon/core';
import { executionUserIdOf } from '@archon/core/operations/run-authorization';
import { generateTitleForUser, resolveTitleRequest, createWorkflowDeps } from '@archon/core';
import { workflowStartRefusal } from '@archon/core/operations/workflow-start-admission';
import type { LaunchOutcome, StartRefusal } from '@archon/core/operations/workflow/launch-outcome';
import { parseWorkflowRunConfig } from '@archon/core/config';
import * as messageDb from '@archon/core/db/messages';
import { getArchonWorkspacesPath } from '@archon/paths';
import { isValidWorkflowName } from '@archon/workflows/command-validation';
import type { RunModelOverrides } from '@archon/workflows/model-validation';
import type { WorkflowRunConfigInput } from '@archon/workflows/schemas/run-config';
import {
  formEntries,
  type OrchestratorDispatch,
  persistUploadedFiles,
} from './api-message-dispatch';
import { authorizeDispatchConversation } from './api-request-auth';
import { apiError, getLog, jsonError, openApiRouteRegistrar } from './api-route-kit';
import { formatValidationIssues } from './openapi-defaults';
import {
  START_REFUSAL_STATUS,
  workflowRunLaunchErrorSchema,
  workflowRunLaunchJsonSchema,
  workflowRunLaunchMultipartSchema,
  workflowRunLaunchResponseSchema,
  type WorkflowRunLaunchError,
} from './schemas/workflow-run-launch.schemas';

const runWorkflowRoute = createRoute({
  method: 'post',
  path: '/api/workflows/{name}/run',
  tags: ['Workflows'],
  summary: 'Run a workflow via the orchestrator (JSON or multipart with file uploads)',
  description:
    'Accepts `application/json` with `{ conversationId, message, inputs?, config?, tiers?, aliases? }` or ' +
    '`multipart/form-data` with `conversationId`, `message`, optional `inputs` and `config` fields ' +
    'holding their objects JSON-encoded, optional `tiers` and `aliases` JSON object fields, ' +
    'and optional file attachments (max 5 files, ' +
    '10 MB each). `message` may be empty: what a run needs to start is decided by the ' +
    "workflow's declared inputs, not by this route. `inputs` supplies values for the workflow's declared `inputs:` " +
    '(#2554). A start the engine refuses is answered before anything is written or queued, ' +
    'with `{ error, refusal: { kind } }`: a workflow that does not resolve ' +
    '(`workflow_unavailable`), a missing required input (`missing_inputs`, whose ' +
    '`refusal.inputs` names them), an undeclared key or an unmet `requires:` ' +
    '(`gate_refused`). For the input refusals `error` is the text `archon workflow run` ' +
    'prints. A start that names `adopt_run_id` is refused as `continuation_refused` when ' +
    "admission refuses the adoption: the project's codebase, a missing estate, a reused " +
    'worktree that is not this project, or the worktree setting of the workflow it resolves. ' +
    "An adoption's input and capability gates are still judged by the dispatch on the definition " +
    'its lane executes. A start whose conversation sits in a worktree, or that continues a ' +
    'paused run of the same workflow in the conversation, is judged by the dispatch. ' +
    'The route answers once the dispatch has created or continued the run, with its `runId`, ' +
    'or has refused the start before any run exists, with `{ error, refusal: { kind } }`: ' +
    'HTTP 400, 409 or 500 by kind. The conversation shows the same refusal. A start queued ' +
    'behind another turn of the conversation answers HTTP 200 without `runId`; its outcome ' +
    'arrives on the conversation when it runs. `config` ' +
    'supplies a sparse runtime layer; `tiers` and `aliases` rebind named model presets above it. ' +
    'Caller-supplied filesystem config paths are rejected. JSON and multipart requests may supply ' +
    '`adopt_run_id` or `supersedes_run_id`, but not both. Unique prefixes resolve in the conversation selected project; ' +
    'full IDs select the exact run. Missing project scope for a prefix, unknown or ambiguous IDs, and non-terminal targets ' +
    'return HTTP 400 before queuing; ambiguity errors list candidates. Execution rechecks targets after queuing. If the ' +
    'conversation holds a run of the same workflow that dispatch would continue, or several ' +
    'it would list, either declaration is refused as `continuation_refused` (HTTP 409) before anything is written or queued, ' +
    'and execution refuses it again before any of those runs is resumed. ' +
    'Beside one failed run the declaration starts a fresh run instead of offering that run ' +
    'for resume; a failed run can itself be the declaration target. ' +
    'A refused continuation names the existing runs: resume one with `/workflow resume <id>`, abandon it ' +
    'with `/workflow abandon <id>` before retrying, or use a conversation with no open run. ' +
    'An accepted fresh supersede records `adopted_from_run_id` and ' +
    '`metadata.continuation.mode: "supersede"` on the new run.',
  request: {
    params: z.object({ name: z.string() }),
    body: {
      required: true,
      content: {
        'application/json': { schema: workflowRunLaunchJsonSchema },
        'multipart/form-data': { schema: workflowRunLaunchMultipartSchema },
      },
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowRunLaunchResponseSchema } },
      description: 'Started, continued, or queued behind another turn',
    },
    400: launchError('Bad request, or a start the dispatch refused'),
    401: jsonError('Authentication required'),
    404: jsonError('Not found'),
    409: launchError('A start that conflicts with runs the conversation holds'),
    500: launchError('Server error, or a start that failed before its run existed'),
    503: jsonError('Identity backend unavailable'),
  },
});

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** A launch request whose body passed validation; nothing is authorized or written yet. */
interface RunLaunchRequest {
  conversationId: string;
  message: string;
  workflowInputs?: Record<string, string>;
  workflowModelOverrides?: RunModelOverrides;
  workflowRunConfig?: WorkflowRunConfigInput;
  // Between-run continuation (#2747): run-id only — no name-based newest-wins.
  adoptRunId?: string;
  supersedesRunId?: string;
  fileEntries: File[];
}

/** The multipart fields that carry an object JSON-encoded, since a form field can only be a string. */
const JSON_FORM_FIELDS = ['inputs', 'tiers', 'aliases', 'config'] as const;

function parseInlineRunConfig(raw: unknown): Parsed<WorkflowRunConfigInput | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  try {
    return { ok: true, value: parseWorkflowRunConfig(raw, { kind: 'http', label: 'inline' }) };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

/** An empty or null map is not supplied: `inputs: {}` takes every declared default. */
function nonEmpty<T extends object>(map: T | null | undefined): T | undefined {
  return map && Object.keys(map).length > 0 ? map : undefined;
}

/**
 * Check a decoded body against the published JSON schema, the one owner of the launch body's
 * shape for both media types. Only the config's registry checks and its normalization live
 * outside it, with the core config parser.
 */
function parseLaunchBody(raw: unknown, fileEntries: File[]): Parsed<RunLaunchRequest> {
  const parsed = workflowRunLaunchJsonSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: formatValidationIssues(parsed.error) };
  const body = parsed.data;
  const runConfig = parseInlineRunConfig(body.config);
  if (!runConfig.ok) return runConfig;
  const tiers = nonEmpty(body.tiers);
  const aliases = nonEmpty(body.aliases);
  return {
    ok: true,
    value: {
      conversationId: body.conversationId,
      message: body.message,
      workflowInputs: nonEmpty(body.inputs),
      workflowModelOverrides:
        tiers || aliases
          ? { ...(tiers ? { tiers } : {}), ...(aliases ? { aliases } : {}) }
          : undefined,
      workflowRunConfig: runConfig.value,
      adoptRunId: body.adopt_run_id,
      supersedesRunId: body.supersedes_run_id,
      fileEntries,
    },
  };
}

/**
 * The multipart schema owns the transport (string fields, the conversationId format, file
 * parts); the JSON schema then owns the decoded content. A malformed encoded field is refused
 * rather than ignored: dropping it would start the run without the values the caller sent.
 */
async function parseMultipartRunRequest(
  c: Context,
  workflowName: string
): Promise<Parsed<RunLaunchRequest>> {
  let body: Record<string, string | File | (string | File)[]>;
  try {
    body = await c.req.parseBody({ all: true });
  } catch (parseErr: unknown) {
    getLog().warn({ err: parseErr }, 'run_workflow.multipart_parse_failed');
    return { ok: false, error: 'Invalid multipart form data' };
  }

  const form = workflowRunLaunchMultipartSchema.safeParse({
    ...body,
    files: formEntries(body.files),
  });
  if (!form.success) return { ok: false, error: formatValidationIssues(form.error) };
  const { files, ...fields } = form.data;
  const decoded: Record<string, unknown> = { ...fields };
  for (const field of JSON_FORM_FIELDS) {
    const raw = fields[field];
    if (raw === undefined) continue;
    try {
      decoded[field] = JSON.parse(raw) as unknown;
    } catch (parseErr: unknown) {
      getLog().warn({ err: parseErr, workflowName, field }, 'run_workflow.form_field_parse_failed');
      return { ok: false, error: `${field} must be JSON-encoded` };
    }
  }
  return parseLaunchBody(decoded, files ?? []);
}

async function parseJsonRunRequest(c: Context): Promise<Parsed<RunLaunchRequest>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch (parseErr: unknown) {
    getLog().warn({ err: parseErr }, 'run_workflow.json_parse_failed');
    return { ok: false, error: 'Invalid JSON in request body' };
  }
  return parseLaunchBody(raw, []);
}

/** An authorized launch with its attachments on disk. */
interface RunLaunch {
  workflowName: string;
  request: RunLaunchRequest;
  actor: StartActor;
  savedFiles: AttachedFile[];
}

async function persistLaunchFiles(
  request: RunLaunchRequest,
  workflowName: string
): ReturnType<typeof persistUploadedFiles> {
  const { conversationId, fileEntries } = request;
  if (fileEntries.length === 0) return { ok: true, savedFiles: [] };
  const result = await persistUploadedFiles(conversationId, fileEntries);
  if (result.ok) {
    getLog().info(
      { conversationId, fileCount: result.savedFiles.length, workflowName },
      'run_workflow.files_uploaded'
    );
  }
  return result;
}

async function removeLaunchFiles(launch: RunLaunch): Promise<void> {
  const { conversationId } = launch.request;
  for (const file of launch.savedFiles) {
    await unlink(file.path).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') {
        getLog().warn({ err, filePath: file.path, conversationId }, 'upload.rollback_failed');
      }
    });
  }
}

/**
 * Persist the user message (same as the message endpoint). File
 * metadata (name/mime/size — no path, since the on-disk file is ephemeral) goes into message
 * metadata when present. Returns false, with the uploads removed, when the message cannot be
 * saved. A run started with an empty message gets no chat row, which would render as an
 * empty bubble, and no title request, which would have nothing to summarize.
 */
async function recordLaunchMessage(conv: Conversation, launch: RunLaunch): Promise<boolean> {
  const { workflowName, request, savedFiles, actor } = launch;
  const userId = executionUserIdOf(actor);
  const meta =
    savedFiles.length > 0
      ? { files: savedFiles.map(f => ({ name: f.name, mimeType: f.mimeType, size: f.size })) }
      : undefined;
  if (!request.message.trim()) return true;
  try {
    await messageDb.addMessage(conv.id, 'user', request.message, meta, userId);
  } catch (e: unknown) {
    getLog().error({ err: e, conversationId: conv.id }, 'message_persistence_failed');
    await removeLaunchFiles(launch);
    return false;
  }
  if (!conv.title) {
    // Resolve the `small` tier (config tiers + per-user prefs) instead of the raw
    // assistant default (#1855). Both calls never throw.
    void resolveTitleRequest(conv.ai_assistant_type, userId).then(titleRequest =>
      titleRequest
        ? generateTitleForUser(
            conv.id,
            request.message,
            titleRequest,
            getArchonWorkspacesPath(),
            userId,
            workflowName
          )
        : undefined
    );
  }
  return true;
}

/**
 * The message and every run option ride typed fields, never a chat command string: tokenizing
 * the message would rewrite it and let a word in it set `--force` (#4159), and encoding inputs
 * would invent a chat grammar (#2554/#2555).
 */
function launchContext(
  launch: RunLaunch,
  onLaunchOutcome: (outcome: LaunchOutcome) => void
): Omit<HandleMessageContext, 'isolationHints'> {
  const { request, savedFiles } = launch;
  const { workflowInputs, workflowModelOverrides, workflowRunConfig } = request;
  return {
    actor: launch.actor,
    onLaunchOutcome,
    workflowName: launch.workflowName,
    ...(savedFiles.length > 0 ? { attachedFiles: savedFiles } : {}),
    ...(workflowInputs ? { workflowInputs } : {}),
    ...(workflowModelOverrides ? { workflowModelOverrides } : {}),
    ...(workflowRunConfig ? { workflowRunConfig } : {}),
    ...(request.adoptRunId ? { workflowAdoptRunId: request.adoptRunId } : {}),
    ...(request.supersedesRunId ? { workflowSupersedesRunId: request.supersedesRunId } : {}),
  };
}

interface RunLaunchDeps {
  dispatchToOrchestrator: OrchestratorDispatch;
}

function continuationFields(
  mode: ContinuationMode,
  runId: string
): Pick<RunLaunchRequest, 'adoptRunId' | 'supersedesRunId'> {
  switch (mode) {
    case CONTINUATION_MODES.adopt:
      return { adoptRunId: runId, supersedesRunId: undefined };
    case CONTINUATION_MODES.supersede:
      return { adoptRunId: undefined, supersedesRunId: runId };
  }
  const exhaustive: never = mode;
  return exhaustive;
}

async function launchWorkflowRun(
  c: Context,
  workflowName: string,
  request: RunLaunchRequest,
  { dispatchToOrchestrator }: RunLaunchDeps
): Promise<Response> {
  // The conversation id arrives in the body, so attachments are written only
  // once it is known that the caller may reach this conversation.
  const access = await authorizeDispatchConversation(c, request.conversationId);
  if ('error' in access) return access.error;

  let declaredContinuation: ResolvedRunContinuation | undefined;
  try {
    declaredContinuation = await resolveRunContinuation({
      store: createWorkflowDeps().store,
      adoptRunId: request.adoptRunId,
      supersedesRunId: request.supersedesRunId,
      codebaseId: access.conversation?.codebase_id,
    });
    if (declaredContinuation) {
      request = {
        ...request,
        ...continuationFields(declaredContinuation.stamp.mode, declaredContinuation.run.id),
      };
    }
  } catch (error) {
    if (error instanceof WorkflowContinuationError) return apiError(c, 400, error.message);
    getLog().error({ err: error }, 'run_continuation_resolution_failed');
    return apiError(c, 500, 'Failed to resolve workflow continuation');
  }

  // The engine's answer to this start, given before anything is written or queued, so a
  // refused start is this request's response and never a later chat message.
  try {
    const refusal = await workflowStartRefusal({
      conversationId: request.conversationId,
      conversation: access.conversation,
      workflowName,
      inputs: request.workflowInputs,
      declaredContinuation,
      actor: access.actor,
    });
    if (refusal !== undefined) return startRefused(c, refusal);
  } catch (error) {
    getLog().error({ err: error, workflowName }, 'run_start_admission_failed');
    return apiError(c, 500, 'Failed to check workflow start');
  }

  const uploaded = await persistLaunchFiles(request, workflowName);
  if (!uploaded.ok) return apiError(c, uploaded.status, uploaded.error);
  const launch: RunLaunch = {
    workflowName,
    request,
    actor: access.actor,
    savedFiles: uploaded.savedFiles,
  };

  try {
    if (access.conversation) {
      const recorded = await recordLaunchMessage(access.conversation, launch);
      if (!recorded) return apiError(c, 500, 'Failed to save workflow request to history');
    }
    const outcome = Promise.withResolvers<LaunchOutcome>();
    const result = await dispatchToOrchestrator(
      request.conversationId,
      request.message,
      launchContext(launch, outcome.resolve),
      launch.savedFiles.length > 0 ? launch.savedFiles : undefined
    );
    // A queued turn has not started; it reports to the conversation when it runs.
    if (result.status !== 'started') return c.json(result);
    const reported = await outcome.promise;
    return reported.started
      ? c.json({ ...result, runId: reported.runId })
      : startRefused(c, reported.refusal);
  } catch (error) {
    getLog().error({ err: error }, 'run_workflow_failed');
    return apiError(c, 500, 'Failed to run workflow');
  }
}

function launchError(description: string): {
  content: { 'application/json': { schema: typeof workflowRunLaunchErrorSchema } };
  description: string;
} {
  return { content: { 'application/json': { schema: workflowRunLaunchErrorSchema } }, description };
}

function startRefused(c: Context, refusal: StartRefusal): Response {
  const body: WorkflowRunLaunchError = {
    error: refusal.message,
    refusal:
      refusal.kind === 'missing_inputs'
        ? { kind: refusal.kind, inputs: [...refusal.inputs] }
        : { kind: refusal.kind },
  };
  return c.json(body, START_REFUSAL_STATUS[refusal.kind]);
}

export function registerWorkflowRunLaunchRoute(app: OpenAPIHono, deps: RunLaunchDeps): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);

  app.openAPIRegistry.registerPath(runWorkflowRoute);
  // The published body schemas are the runtime check, applied in the handler: Hono's form
  // validator cannot normalize one repeated file part into a list or decode the JSON-encoded
  // fields, and the workflow name is checked before the body.
  const { body: _body, ...request } = runWorkflowRoute.request;
  const runtimeRoute = { ...runWorkflowRoute, request, hide: true };
  registerOpenApiRoute(runtimeRoute, async c => {
    const workflowName = c.req.param('name') ?? '';
    if (!isValidWorkflowName(workflowName)) {
      return apiError(c, 400, 'Invalid workflow name');
    }
    const parsed = (c.req.header('content-type') ?? '').includes('multipart/form-data')
      ? await parseMultipartRunRequest(c, workflowName)
      : await parseJsonRunRequest(c);
    if (!parsed.ok) return apiError(c, 400, parsed.error);
    return launchWorkflowRun(c, workflowName, parsed.value, deps);
  });
}

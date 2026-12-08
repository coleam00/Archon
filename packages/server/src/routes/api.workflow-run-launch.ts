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
import { TIER_NAMES, isTierName } from '@archon/workflows/model-validation';
import type { RunModelOverrides } from '@archon/workflows/model-validation';
import type { WorkflowRunConfigInput } from '@archon/workflows/schemas/run-config';
import { type OrchestratorDispatch, persistUploadedFiles } from './api-message-dispatch';
import { authorizeDispatchConversation } from './api-request-auth';
import { apiError, getLog, jsonError, openApiRouteRegistrar } from './api-route-kit';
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
    "return HTTP 400 before queuing; an ambiguous prefix's error names up to five matching run IDs, newest first, and counts the rest. Execution rechecks targets after queuing. If the " +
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

/**
 * Validate a run request's declared-inputs map (#2554): a flat object whose every
 * value is a string, which is exactly the shape `readSubrunMetadata` will accept back
 * off the run row. Refuse anything else here rather than let it be persisted into a
 * shape the engine silently reads as absent.
 *
 * An empty object resolves to `undefined` so a caller sending `{}` is treated as
 * having supplied nothing, taking every declared default.
 */
function parseRunInputsField(
  raw: unknown
): { ok: true; inputs?: Record<string, string> } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'inputs must be an object mapping input names to strings' };
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  const badKey = entries.find(([, value]) => typeof value !== 'string')?.[0];
  if (badKey !== undefined) {
    return { ok: false, error: `inputs value for '${badKey}' must be a string` };
  }
  return {
    ok: true,
    inputs: entries.length > 0 ? (raw as Record<string, string>) : undefined,
  };
}

function parseRunModelOverridesFields(
  rawTiers: unknown,
  rawAliases: unknown
): { ok: true; overrides?: RunModelOverrides } | { ok: false; error: string } {
  const parseMap = (
    raw: unknown,
    label: 'tiers' | 'aliases'
  ): { ok: true; value?: Record<string, string> } | { ok: false; error: string } => {
    if (raw === undefined || raw === null) return { ok: true };
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: `${label} must be an object mapping names to model specs` };
    }
    const entries = Object.entries(raw as Record<string, unknown>);
    for (const [name, spec] of entries) {
      if (typeof spec !== 'string' || spec.trim().length === 0) {
        return { ok: false, error: `${label} value for '${name}' must be a non-empty string` };
      }
      if (label === 'tiers' && !isTierName(name)) {
        return {
          ok: false,
          error: `Invalid tier '${name}'. Supported tiers: ${TIER_NAMES.join(', ')}`,
        };
      }
      if (label === 'aliases' && !name.startsWith('@')) {
        return { ok: false, error: `Alias '${name}' must start with '@'` };
      }
    }
    return {
      ok: true,
      value: entries.length > 0 ? (raw as Record<string, string>) : undefined,
    };
  };

  const tiers = parseMap(rawTiers, 'tiers');
  if (!tiers.ok) return tiers;
  const aliases = parseMap(rawAliases, 'aliases');
  if (!aliases.ok) return aliases;
  if (!tiers.value && !aliases.value) return { ok: true };
  return {
    ok: true,
    overrides: {
      ...(tiers.value ? { tiers: tiers.value } : {}),
      ...(aliases.value ? { aliases: aliases.value } : {}),
    } as RunModelOverrides,
  };
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

type FormValue = string | File | (string | File)[];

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

type RunLaunchOptions = Omit<RunLaunchRequest, 'conversationId' | 'message' | 'fileEntries'>;

const CONFIG_PATH_REFUSAL = 'configPath is not supported; send validated config content';

function parseInlineRunConfig(raw: unknown): Parsed<WorkflowRunConfigInput | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  try {
    return { ok: true, value: parseWorkflowRunConfig(raw, { kind: 'http', label: 'inline' }) };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

/**
 * Decode a multipart field that carries an object JSON-encoded, since a form field can only be
 * a string. A malformed field is refused rather than ignored — silently dropping it would start
 * the run without the values the caller thought it sent.
 */
function decodeFormJsonField(
  raw: FormValue | undefined,
  error: string,
  logEvent: string,
  logContext: Record<string, string>
): Parsed<unknown> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string') return { ok: false, error };
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch (parseErr: unknown) {
    getLog().warn({ err: parseErr, ...logContext }, logEvent);
    return { ok: false, error };
  }
}

function parseMultipartRunOptions(
  body: Record<string, FormValue>,
  workflowName: string
): Parsed<RunLaunchOptions> {
  // Declared inputs (#2554).
  const decodedInputs = decodeFormJsonField(
    body.inputs,
    'inputs must be a JSON-encoded object of string values',
    'run_workflow.inputs_parse_failed',
    { workflowName }
  );
  if (!decodedInputs.ok) return decodedInputs;
  const inputs = parseRunInputsField(decodedInputs.value);
  if (!inputs.ok) return inputs;

  const decodeModelMap = (label: 'tiers' | 'aliases'): Parsed<unknown> =>
    decodeFormJsonField(
      body[label],
      `${label} must be a JSON-encoded object`,
      'run_workflow.model_overrides_parse_failed',
      { workflowName, field: label }
    );
  const tiers = decodeModelMap('tiers');
  if (!tiers.ok) return tiers;
  const aliases = decodeModelMap('aliases');
  if (!aliases.ok) return aliases;
  const overrides = parseRunModelOverridesFields(tiers.value, aliases.value);
  if (!overrides.ok) return overrides;

  const decodedConfig = decodeFormJsonField(
    body.config,
    'config must be a JSON-encoded object',
    'run_workflow.config_parse_failed',
    { workflowName }
  );
  if (!decodedConfig.ok) return decodedConfig;
  const runConfig = parseInlineRunConfig(decodedConfig.value);
  if (!runConfig.ok) return runConfig;

  return {
    ok: true,
    value: {
      workflowInputs: inputs.inputs,
      workflowModelOverrides: overrides.overrides,
      workflowRunConfig: runConfig.value,
    },
  };
}

async function parseMultipartRunRequest(
  c: Context,
  workflowName: string
): Promise<Parsed<RunLaunchRequest>> {
  let body: Record<string, FormValue>;
  try {
    body = await c.req.parseBody({ all: true });
  } catch (parseErr: unknown) {
    getLog().warn({ err: parseErr }, 'run_workflow.multipart_parse_failed');
    return { ok: false, error: 'Invalid multipart form data' };
  }

  const { message, conversationId } = body;
  if (typeof message !== 'string') return { ok: false, error: 'message must be a string' };
  if (typeof conversationId !== 'string' || !conversationId || !/^[\w-]+$/.test(conversationId)) {
    return { ok: false, error: 'conversationId must be a non-empty alphanumeric string' };
  }
  if (body.configPath !== undefined) return { ok: false, error: CONFIG_PATH_REFUSAL };

  const options = parseMultipartRunOptions(body, workflowName);
  if (!options.ok) return options;
  const continuation = parseContinuationFields(body);
  if (!continuation.ok) return continuation;
  const files =
    body.files === undefined ? [] : Array.isArray(body.files) ? body.files : [body.files];
  const fileEntries: File[] = [];
  for (const file of files) {
    if (!(file instanceof File)) return { ok: false, error: 'files must contain only file parts' };
    fileEntries.push(file);
  }
  return {
    ok: true,
    value: {
      conversationId,
      message,
      ...options.value,
      ...continuation.value,
      fileEntries,
    },
  };
}

function parseRunIdField(raw: unknown, field: string): Parsed<string | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string' || !raw) {
    return { ok: false, error: `${field} must be a non-empty run id` };
  }
  return { ok: true, value: raw };
}

function parseContinuationFields(body: {
  adopt_run_id?: unknown;
  supersedes_run_id?: unknown;
}): Parsed<Pick<RunLaunchRequest, 'adoptRunId' | 'supersedesRunId'>> {
  const adopt = parseRunIdField(body.adopt_run_id, 'adopt_run_id');
  if (!adopt.ok) return adopt;
  const supersede = parseRunIdField(body.supersedes_run_id, 'supersedes_run_id');
  if (!supersede.ok) return supersede;
  if (adopt.value && supersede.value) {
    return { ok: false, error: 'adopt_run_id and supersedes_run_id are mutually exclusive' };
  }
  return { ok: true, value: { adoptRunId: adopt.value, supersedesRunId: supersede.value } };
}

async function parseJsonRunRequest(c: Context): Promise<Parsed<RunLaunchRequest>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch (parseErr: unknown) {
    getLog().warn({ err: parseErr }, 'run_workflow.json_parse_failed');
    return { ok: false, error: 'Invalid JSON in request body' };
  }

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Request body must be a JSON object' };
  }
  const body = raw as Record<string, unknown>;
  const { conversationId, message } = body;
  if (typeof conversationId !== 'string' || !conversationId) {
    return { ok: false, error: 'conversationId must be a non-empty string' };
  }
  if (typeof message !== 'string') return { ok: false, error: 'message must be a string' };
  if (body.configPath !== undefined) return { ok: false, error: CONFIG_PATH_REFUSAL };

  const inputs = parseRunInputsField(body.inputs);
  if (!inputs.ok) return inputs;
  const continuation = parseContinuationFields(body);
  if (!continuation.ok) return continuation;
  const overrides = parseRunModelOverridesFields(body.tiers, body.aliases);
  if (!overrides.ok) return overrides;
  const runConfig = parseInlineRunConfig(body.config);
  if (!runConfig.ok) return runConfig;

  return {
    ok: true,
    value: {
      conversationId,
      message,
      workflowInputs: inputs.inputs,
      workflowModelOverrides: overrides.overrides,
      workflowRunConfig: runConfig.value,
      ...continuation.value,
      fileEntries: [],
    },
  };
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
  // Hono installs validators for both media types when body is required. Keep
  // manual parsing and its error order, while publishing the complete contract.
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

import type { StartRunArgs } from '../primitives/launch';
export type { StartRunArgs } from '../primitives/launch';
import type { paths } from '../../../lib/api.generated';
import { HttpError, requestJson } from '../lib/http';

type WorkflowRunLaunchJson =
  paths['/api/workflows/{name}/run']['post']['requestBody']['content']['application/json'];
type WorkflowRunLaunchMultipart =
  paths['/api/workflows/{name}/run']['post']['requestBody']['content']['multipart/form-data'];
type WorkflowRunBody = Pick<
  WorkflowRunLaunchJson,
  'conversationId' | 'message' | 'inputs' | 'tiers' | 'aliases' | 'adopt_run_id'
>;

/**
 * Start a run: hides the legacy conversation coupling from the console UI. Returns the id of
 * the run it started, or undefined for a start queued behind other work.
 *
 *   1. POST /api/conversations           → { conversationId, id }
 *      `conversationId` is the platform id (`web-<ts>-<rand>`); the dispatch
 *      route looks the conversation up by platform id, not DB UUID.
 *   2. POST /api/workflows/:name/run     → { accepted, status, runId? }
 *      The route answers once the dispatch has created its run (`runId`) or
 *      refused the start. A start queued behind other work has no `runId` yet;
 *      the runs feed shows it when it starts.
 *
 *      A 4xx answer, or any answer that carries a `refusal`, means no run owns
 *      the conversation from step 1: startRun soft-deletes it and rethrows the
 *      refusal. Any other 5xx or a transport failure keeps it, because a proxy
 *      error can hide a start the server accepted.
 *
 *      With files attached the dispatch route accepts multipart/form-data,
 *      mirroring /api/conversations/:id/message. Without files we use JSON.
 */
export async function startRun({
  projectId,
  workflow,
  message,
  files,
  inputs,
  tiers,
  aliases,
  adoptRunId,
}: StartRunArgs): Promise<string | undefined> {
  const conv = await requestJson('/api/conversations', 'post', { body: { codebaseId: projectId } });

  const hasInputs = inputs !== undefined && Object.keys(inputs).length > 0;
  const hasTiers = tiers !== undefined && Object.keys(tiers).length > 0;
  const hasAliases = aliases !== undefined && Object.keys(aliases).length > 0;

  const body = {
    conversationId: conv.conversationId,
    message,
    ...(hasInputs ? { inputs } : {}),
    ...(hasTiers ? { tiers } : {}),
    ...(hasAliases ? { aliases } : {}),
    ...(adoptRunId !== undefined && adoptRunId !== '' ? { adopt_run_id: adoptRunId } : {}),
  } satisfies WorkflowRunBody;

  try {
    const { runId } = await requestJson('/api/workflows/{name}/run', 'post', {
      params: { name: workflow },
      body: files !== undefined && files.length > 0 ? buildRunForm(body, files) : body,
    });
    return runId;
  } catch (err) {
    if (err instanceof HttpError && startedNoRun(err)) {
      await discardConversation(conv.conversationId);
    }
    throw err;
  }
}

/** A 4xx, or an answer that names the dispatch's refusal: no run exists. */
function startedNoRun(err: HttpError): boolean {
  if (err.status < 500) return true;
  const body = err.serverBody;
  return typeof body === 'object' && body !== null && 'refusal' in body;
}

/** The refusal is what the operator needs to see, so a failed cleanup is only logged. */
async function discardConversation(conversationId: string): Promise<void> {
  try {
    await requestJson('/api/conversations/{id}', 'delete', { params: { id: conversationId } });
  } catch (err) {
    console.warn('[console] start-run cleanup failed', { conversationId, err });
  }
}

function buildRunForm(body: WorkflowRunBody, files: File[]): FormData {
  // Multipart path: don't set Content-Type — the browser adds the boundary.
  const form = new FormData();
  const fields = {
    conversationId: body.conversationId,
    message: body.message,
    inputs: JSON.stringify(body.inputs),
    tiers: JSON.stringify(body.tiers),
    aliases: JSON.stringify(body.aliases),
    adopt_run_id: body.adopt_run_id,
  } satisfies { [Key in keyof Required<WorkflowRunBody>]: WorkflowRunLaunchMultipart[Key] };
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) {
      form.append(key, value);
    }
  }
  const filesKey = 'files' satisfies keyof WorkflowRunLaunchMultipart;
  for (const file of files) {
    form.append(filesKey, file, file.name);
  }
  return form;
}

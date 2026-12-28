/**
 * Chat workflow dispatch: starting, resuming and continuing workflow runs on behalf of a
 * conversation, through the operator table's `runStart` and `runResume`. `handleMessage` in
 * orchestrator-agent.ts stays the public entry and calls in here; the dispatch phases live
 * under `./dispatch/`.
 */
import { spellWorkflowChatCommand } from '@archon/workflows/deps';
import type { StartActor } from '../operations/run-authorization';
import type { IPlatformAdapter, Conversation, Codebase, WorkflowRequest } from '../types';
import * as codebaseDb from '../db/codebases';
import { dispatchWorkflowRequest } from './dispatch/dispatch-request';
import type { WorkflowDispatchOptions } from './dispatch/scope';

export type { WorkflowDispatchOptions } from './dispatch/scope';

/** Dispatch a workflow request in `codebase` for the conversation. */
export async function dispatchOrchestratorWorkflow(
  platform: IPlatformAdapter,
  conversationId: string,
  conversation: Conversation,
  codebase: Codebase,
  request: WorkflowRequest,
  actor: StartActor,
  options: WorkflowDispatchOptions
): Promise<void> {
  await dispatchWorkflowRequest({
    platform,
    conversationId,
    conversation,
    codebase,
    request,
    actor,
    options,
  });
}

/**
 * Handle /workflow run command when project context may be missing.
 * Implements Edge Case E2 from the plan.
 */
export async function handleWorkflowRunCommand(
  platform: IPlatformAdapter,
  conversationId: string,
  conversation: Conversation,
  request: WorkflowRequest,
  actor: StartActor,
  options: WorkflowDispatchOptions
): Promise<void> {
  // Check if conversation has a project
  if (conversation.codebase_id) {
    const codebase = await codebaseDb.getCodebase(conversation.codebase_id);
    if (!codebase) {
      await platform.sendMessage(conversationId, 'Codebase not found.');
      return;
    }

    await dispatchOrchestratorWorkflow(
      platform,
      conversationId,
      conversation,
      codebase,
      request,
      actor,
      options
    );
    return;
  }

  const codebases = await codebaseDb.listCodebaseClaims();

  if (codebases.length === 0) {
    await platform.sendMessage(
      conversationId,
      'No projects registered. Ask me to set up a project first.'
    );
    return;
  }

  // Never pick a project for the user, even when only one is registered.
  const projectList = codebases.map(c => `- ${c.name}`).join('\n');
  await platform.sendMessage(
    conversationId,
    `Which project should this workflow run on?\n\n${projectList}\n\nReply with the project name, or choose one with \`/setproject <name>\` and then use: ${spellWorkflowChatCommand(platform, `run ${request.definition.name} "${request.args}"`)}`
  );
}

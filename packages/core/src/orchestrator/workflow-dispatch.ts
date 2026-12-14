/**
 * Chat workflow dispatch: starting, resuming and continuing workflow runs on
 * behalf of a conversation. `handleMessage` in orchestrator-agent.ts stays the
 * public entry and calls in here; the dispatch phases live under `./dispatch/`.
 */
import { withCapturedSource } from '@archon/workflows/run-source';
import { refuseStart } from '../operations/workflow/launch-outcome';
import type { WorkflowSource } from '@archon/workflows/schemas/workflow';
import { spellWorkflowChatCommand } from '@archon/workflows/deps';
import type { StartActor } from '../operations/run-authorization';
import type {
  IPlatformAdapter,
  HandleMessageContext,
  Conversation,
  Codebase,
  WorkflowRequest,
} from '../types';
import * as codebaseDb from '../db/codebases';
import { dispatchOrchestratorWorkflowOwned } from './dispatch/owned-dispatch';
import type { WorkflowDispatchOptions } from './dispatch/scope';

export type { WorkflowDispatchOptions } from './dispatch/scope';

/**
 * Dispatch a workflow, owning any capture it takes.
 *
 * A thin owner around the implementation, matching the CLI's shape. The implementation has
 * five ordinary early returns after a capture is allocated — the inputs gate, the GitHub
 * requirement gate, an isolation error, a resume with no working path, and the routine
 * "resume or force?" menu — and every one of them used to abandon a complete frozen tree.
 */
export async function dispatchOrchestratorWorkflow(
  platform: IPlatformAdapter,
  conversationId: string,
  conversation: Conversation,
  codebase: Codebase,
  request: WorkflowRequest,
  actor: StartActor,
  isolationHints?: HandleMessageContext['isolationHints'],
  source?: WorkflowSource,
  options?: WorkflowDispatchOptions
): Promise<void> {
  await withCapturedSource(owner =>
    dispatchOrchestratorWorkflowOwned({
      owner,
      platform,
      conversationId,
      conversation,
      codebase,
      request,
      actor,
      isolationHints,
      source,
      options,
    })
  );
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
  isolationHints?: HandleMessageContext['isolationHints'],
  options?: WorkflowDispatchOptions
): Promise<void> {
  // Check if conversation has a project
  if (conversation.codebase_id) {
    const codebase = await codebaseDb.getCodebase(conversation.codebase_id);
    if (!codebase) {
      await refuseStart({ platform, conversationId, options }, 'no_project', 'Codebase not found.');
      return;
    }

    // Route through dispatchOrchestratorWorkflow so validateAndResolveIsolation
    // always runs — ensures a worktree is created regardless of how the codebase
    // was registered (local path or GitHub URL clone).
    await dispatchOrchestratorWorkflow(
      platform,
      conversationId,
      conversation,
      codebase,
      request,
      actor,
      isolationHints,
      undefined,
      options
    );
    return;
  }

  const codebases = await codebaseDb.listCodebases();

  if (codebases.length === 0) {
    await refuseStart(
      { platform, conversationId, options },
      'no_project',
      'No projects registered. Ask me to set up a project first.'
    );
    return;
  }

  // Never pick a project for the user, even when only one is registered.
  const projectList = codebases.map(c => `- ${c.name}`).join('\n');
  await refuseStart(
    { platform, conversationId, options },
    'no_project',
    `Which project should this workflow run on?\n\n${projectList}\n\nReply with the project name, or choose one with \`/setproject <name>\` and then use: ${spellWorkflowChatCommand(platform, `run ${request.definition.name} "${request.args}"`)}`
  );
}

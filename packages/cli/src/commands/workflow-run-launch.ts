import { cliUserIdOf } from '../utils/cli-user';
import type { ExecutionContext } from '@archon/isolation';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { Codebase } from '@archon/core/schemas/codebase';
import { toPersistedMessageMetadata } from '@archon/core/types';
import {
  assertRunCredentials,
  type PreparedRunAiConfiguration,
} from '@archon/workflows/run-preflight';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { CLIAdapter } from '../adapters/cli-adapter';
import {
  destinationCorrelationId,
  getLog,
  resolveRunDestination,
  type RunDestination,
} from './workflow-shared';
import {
  prepareFolderExecution,
  resolveResumeCodebase,
  type FolderExecution,
} from './workflow-isolation';
import {
  prepareResumeAiConfiguration,
  type OwnedRunAdmission,
  type OwnedRunRequest,
} from './workflow-run-admission';

type RunConversation = Extract<RunDestination, { kind: 'conversation' }>['conversation'];

/** Where the resumed container run executes: its recorded folder, then its container's. */
export interface RunWorkspace {
  workingCwd: string;
  isolationEnvId: string | undefined;
  /** The host's until the restarted container sets it. */
  execContext: ExecutionContext;
  /**
   * The restarted container's backend — held so the CLI tears it down after a
   * TERMINAL run (a PAUSED run keeps its suspended container for the next resume). The
   * engine drives suspend + the write-back gate through the same backend; the CLI only
   * resumes and destroys.
   */
  container: FolderExecution['container'] | undefined;
}

/** A resumed run, settled up to provisioning its workspace. */
export interface ForegroundLaunch {
  readonly request: OwnedRunRequest;
  readonly admission: OwnedRunAdmission;
  readonly conversationId: string;
  readonly conversation: RunConversation | undefined;
  readonly adapter: CLIAdapter;
  readonly codebase: Codebase;
  /**
   * The codebase's stored default branch, used as the base-branch fallback when repo
   * config sets no worktree.baseBranch ($BASE_BRANCH resolution and child isolation).
   */
  readonly codebaseDefaultBranch: string | undefined;
  /** The run being resumed; the executor performs no implicit resume detection. */
  readonly resumable: WorkflowRun;
  readonly preparedAiConfiguration: PreparedRunAiConfiguration;
  readonly workspace: RunWorkspace;
}

/** Resolve the resumed run's destination, project, checkout, and AI configuration, in that order. */
export async function prepareForegroundLaunch(
  request: OwnedRunRequest,
  admission: OwnedRunAdmission
): Promise<ForegroundLaunch> {
  const { host, cwd, workflowName, options } = request;
  console.log(`Running workflow: ${workflowName}`);
  console.log(`Working directory: ${cwd}`);
  console.log('');

  const resumable = admission.continuationRun;
  const destination = await resolveRunDestination(host, resumable);
  const conversation = destination.kind === 'conversation' ? destination.conversation : undefined;
  const codebase = await resolveResumeCodebase(host, cwd, options.codebaseId);
  const workspace: RunWorkspace = {
    workingCwd: cwd,
    isolationEnvId: undefined,
    execContext: { kind: 'host' },
    container: undefined,
  };
  if (codebase.kind !== 'folder')
    throw new Error(
      `Cannot resume container run '${resumable.id}': its project ${codebase.name} is not a folder project, so its container cannot be restarted.`
    );
  bindResumableRun(workflowName, resumable, workspace);
  const preparedAiConfiguration = await prepareResumeAiConfiguration(request, admission, {
    cwd: workspace.workingCwd,
    codebaseId: codebase.id,
  });

  return {
    request,
    admission,
    conversationId: destinationCorrelationId(destination),
    conversation,
    adapter: createRunAdapter(host, conversation),
    codebase,
    codebaseDefaultBranch: codebase.default_branch?.trim() || undefined,
    resumable,
    preparedAiConfiguration,
    workspace,
  };
}

function createRunAdapter(
  host: WorkflowHost,
  conversation: RunConversation | undefined
): CLIAdapter {
  return new CLIAdapter({
    recordMessage: conversation
      ? async (_id, message, metadata): Promise<void> => {
          await host.records.messages.addMessage(
            conversation.id,
            'assistant',
            message,
            toPersistedMessageMetadata(metadata)
          );
        }
      : undefined,
  });
}

/** Bind the resumed run's recorded working path. */
function bindResumableRun(
  workflowName: string,
  resumable: WorkflowRun,
  workspace: RunWorkspace
): void {
  getLog().info(
    { workflowRunId: resumable.id, workflowName, workingPath: resumable.working_path },
    'workflow.resume_found_resumable'
  );

  // A container run IS resumable: the overlay lives on a persisted volume the
  // resume rediscovers and restarts (`prepareFolderExecution`).

  // Reuse the working path from the resumable run (checked to exist during selection).
  if (resumable.working_path) workspace.workingCwd = resumable.working_path;

  console.log(`Resuming workflow run: ${resumable.id}`);
  console.log(`Working path: ${workspace.workingCwd}`);
  console.log('');
}

/**
 * Restart the container the resumed run executes in, through its folder backend, and check its
 * native login there. The container belongs to the run, so a refusal keeps it for the next resume.
 */
export async function provisionWorkspace(
  launch: ForegroundLaunch,
  resumable: WorkflowRun
): Promise<void> {
  const { request, codebase, workspace } = launch;
  const folder = await prepareFolderExecution({ host: request.host, codebase, resumable });
  workspace.workingCwd = folder.workingCwd;
  workspace.execContext = folder.execContext;
  workspace.container = folder.container;
  workspace.isolationEnvId = folder.container.envId;
  await assertRunCredentials(request.host.deps, launch.preparedAiConfiguration, {
    cwd: workspace.workingCwd,
    execContext: workspace.execContext,
  });
}

/** A chat-origin run keeps its history: the conversation follows the run's workspace. */
export async function recordConversationLaunch(launch: ForegroundLaunch): Promise<void> {
  const { request, conversation, codebase, workspace } = launch;
  if (conversation === undefined) return;
  const { host } = request;
  try {
    const bound = await host.records.conversations.bindConversationCheckout(
      conversation.id,
      codebase.id,
      {
        cwd: workspace.workingCwd,
        isolation_env_id: workspace.isolationEnvId ?? null,
      }
    );
    if (!bound) {
      getLog().warn(
        { conversationId: conversation.id, codebaseId: codebase.id },
        'cli_conversation_checkout_bind_skipped'
      );
      console.warn(
        `Warning: conversation ${conversation.id} is not on this run's project; ` +
          'continuing this run in its own checkout and appending to conversation history.'
      );
    }
  } catch (error) {
    const err = error as Error;
    throw new Error(`Failed to update conversation: ${err.message}`);
  }

  try {
    await host.records.messages.addMessage(
      conversation.id,
      'user',
      request.userMessage,
      undefined,
      cliUserIdOf(launch.admission.cliUser)
    );
  } catch (error) {
    getLog().warn(
      { err: error as Error, conversationId: conversation.id },
      'cli_user_message_persist_failed'
    );
  }
}

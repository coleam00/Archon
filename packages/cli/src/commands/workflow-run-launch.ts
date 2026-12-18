import { cliUserIdOf } from '../utils/cli-user';
import { recordWorktreeAdoption } from '@archon/isolation';
import type { ExecutionContext } from '@archon/isolation';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { Codebase } from '@archon/core/schemas/codebase';
import { toPersistedMessageMetadata } from '@archon/core/types';
import {
  assertRunCredentials,
  type PreparedRunAiConfiguration,
} from '@archon/workflows/run-preflight';
import { isContainerRun, type WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { CLIAdapter } from '../adapters/cli-adapter';
import {
  destinationCorrelationId,
  getLog,
  resolveRunDestination,
  type RunDestination,
} from './workflow-shared';
import {
  assertInheritedWorkflowExecutionCwd,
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

/** Where the resumed run executes: its recorded checkout, or its folder backend's. */
export interface RunWorkspace {
  workingCwd: string;
  isolationEnvId: string | undefined;
  /**
   * Repo/worktree and folder-in-place both run on the host; the folder-backend seam sets
   * this, and a container run's restarted container flips it to a container context.
   */
  execContext: ExecutionContext;
  /**
   * A folder-project container run's backend — held so the CLI tears it down after a
   * TERMINAL run (a PAUSED run keeps its suspended container for the next resume). The
   * engine drives suspend + the write-back gate through the same backend; the CLI only
   * resumes and destroys.
   */
  container: FolderExecution['container'];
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
  /**
   * A folder project's container run, whose container is restarted only once the engine
   * admits the resume (`prepareExecution`), from the run's stamped isolation.
   */
  readonly resumesInContainer: boolean;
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
  await bindResumableRun(host, workflowName, resumable, codebase, workspace);
  const isFolderCodebase = codebase.kind === 'folder';
  if (!isFolderCodebase) await assertInheritedWorkflowExecutionCwd(host, workspace.workingCwd);
  const resumesInContainer = isFolderCodebase && isContainerRun(resumable);
  const preparedAiConfiguration = await prepareResumeAiConfiguration(request, admission, {
    cwd: workspace.workingCwd,
    codebaseId: codebase.id,
    executesInContainer: resumesInContainer,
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
    resumesInContainer,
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

/** Bind the resumed run's recorded checkout, and the isolation environment that owns it. */
async function bindResumableRun(
  host: WorkflowHost,
  workflowName: string,
  resumable: WorkflowRun,
  codebase: Codebase,
  workspace: RunWorkspace
): Promise<void> {
  getLog().info(
    { workflowRunId: resumable.id, workflowName, workingPath: resumable.working_path },
    'workflow.resume_found_resumable'
  );

  // A container run IS resumable: the overlay lives on a persisted volume the
  // resume rediscovers and restarts (`prepareFolderExecution`).

  // Reuse the working path from the resumable run (checked to exist during selection).
  if (resumable.working_path) workspace.workingCwd = resumable.working_path;

  // Look up the isolation environment that owns this working path (if any)
  const allEnvs = await host.records.isolation.listByCodebase(codebase.id);
  const matchingEnv = allEnvs.find(e => e.working_path === workspace.workingCwd);
  if (matchingEnv) {
    await recordWorktreeAdoption(host.records.isolation, matchingEnv, codebase.default_cwd);
    workspace.isolationEnvId = matchingEnv.id;
    getLog().info(
      { envId: workspace.isolationEnvId, workingPath: workspace.workingCwd },
      'workflow.resume_env_found'
    );
  }

  console.log(`Resuming workflow run: ${resumable.id}`);
  console.log(`Working path: ${workspace.workingCwd}`);
  console.log('');
}

/**
 * Provision the workspace the resumed run executes in: a folder project goes through its
 * folder backend, restarting a container run's container; any other run executes in its
 * recorded checkout as it is.
 */
export async function provisionWorkspace(
  launch: ForegroundLaunch,
  resumable: WorkflowRun = launch.resumable
): Promise<void> {
  const { request, codebase, workspace } = launch;
  if (codebase.kind !== 'folder') return;
  const folder = await prepareFolderExecution({
    host: request.host,
    codebase,
    resumable,
    workingCwd: workspace.workingCwd,
  });
  workspace.workingCwd = folder.workingCwd;
  workspace.execContext = folder.execContext;
  if (folder.container) {
    workspace.container = folder.container;
    workspace.isolationEnvId = folder.container.envId;
  }
  // Native authentication inside the restarted container. Host runs were checked before
  // isolation. The container belongs to the run, so a refusal keeps it for the next resume.
  if (workspace.execContext.kind === 'container') {
    await assertRunCredentials(request.host.deps, launch.preparedAiConfiguration, {
      cwd: workspace.workingCwd,
      execContext: workspace.execContext,
    });
  }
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
        `Warning: conversation ${conversation.id} is now bound to another project; ` +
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

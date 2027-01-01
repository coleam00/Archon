import { tellOperator } from '@archon/paths/operator-warning';
import type { IPlatformAdapter, Conversation, Codebase, AttachedFile } from '../types';
import { ConversationNotFoundError } from '../types';
import * as db from '../db/conversations';
import * as codebaseDb from '../db/codebases';
import { getArchonWorkspacesPath } from '@archon/paths';
import { getDefaultRemote, syncWorkspace, toBranchName, toRepoPath } from '@archon/git';
import type { WorkspaceSyncResult } from '@archon/git';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import {
  liveSourceRoots,
  workflowSourceConfigFrom,
  type LiveWorkflowSourceRoots,
} from '@archon/workflows/workflow-source';
import type { WorkflowWithSource, WorkflowLoadError } from '@archon/workflows/schemas/workflow';
import { resolveWorkflowSourceRoot } from '../utils/workflow-source-root';
import { loadConfig, loadRepoConfig } from '../config/config-loader';
import type { MergedConfig } from '../config/config-types';
import * as messageDb from '../db/messages';
import { normalizeMetadata } from '../db/workflow-run-normalization';
import * as workflowDb from '../db/workflows';
import { readRunNeeds, type RunNeedsSource } from '@archon/workflows/run-needs';
import { formatPausedGateSection, formatWorkflowContextSection } from './prompt-builder';
import type { WorkflowResultContext } from './prompt-builder';
import { getLog } from './agent-log';
import { chatWriters } from './chat-writers';

/** Copy parent conversation's project context to child thread if missing */
export async function inheritThreadContext(
  platform: IPlatformAdapter,
  conversation: Conversation,
  parentConversationId: string | undefined,
  conversationId: string
): Promise<Conversation> {
  if (!parentConversationId || conversation.codebase_id) return conversation;

  const parentConversation = await db.getConversationByPlatformId(
    platform.getPlatformType(),
    parentConversationId
  );
  if (!parentConversation?.codebase_id) return conversation;

  try {
    await chatWriters.updateConversation(conversation.id, {
      codebase_id: parentConversation.codebase_id,
      cwd: parentConversation.cwd,
    });
    const refreshed = await chatWriters.getOrCreateConversation(
      platform.getPlatformType(),
      conversationId
    );
    getLog().debug({ conversationId, parentConversationId }, 'thread_context_inherited');
    return refreshed;
  } catch (err) {
    if (err instanceof ConversationNotFoundError) {
      getLog().warn({ conversationId: conversation.id }, 'thread_inheritance_failed');
      return conversation;
    }
    throw err;
  }
}

interface DiscoverResult {
  workflows: WorkflowWithSource[];
  errors: readonly WorkflowLoadError[];
  syncResult?: WorkspaceSyncResult;
  syncError?: string;
  config?: MergedConfig;
  codebase?: Codebase | null;
  /** Remote name used for the workspace sync (undefined when no sync ran). */
  remote?: string;
}

/** Discover global + repo-specific workflows, merge by name (repo overrides global) */
export async function discoverAllWorkflows(conversation: Conversation): Promise<DiscoverResult> {
  let workflows: WorkflowWithSource[] = [];
  const allErrors: WorkflowLoadError[] = [];
  let syncResult: WorkspaceSyncResult | undefined;
  let syncError: string | undefined;
  let config: MergedConfig | undefined;
  let codebase: Codebase | null | undefined;
  let remote: string | undefined;

  try {
    // Home-scoped workflows at ~/.archon/workflows/ are discovered automatically
    // by discoverWorkflowsWithConfig — no option needed.
    const result = await discoverWorkflowsWithConfig(getArchonWorkspacesPath(), loadConfig);
    workflows = [...result.workflows];
    allErrors.push(...result.errors);
  } catch (error) {
    const err = error as Error;
    getLog().warn({ err, errorType: err.constructor.name }, 'global_workflow_discovery_failed');
    tellOperator(
      `The install's workflows could not be listed, so chat cannot start them: ${err.message}`
    );
  }

  if (conversation.codebase_id) {
    try {
      codebase = await codebaseDb.getCodebase(conversation.codebase_id);
    } catch (error) {
      getLog().warn({ err: error as Error }, 'repo_workflow_discovery_failed');
      tellOperator(
        `The project's workflows could not be listed, so chat cannot start them: ${(error as Error).message}`
      );
    }
  }
  if (codebase) {
    ({ syncResult, syncError, remote } = await syncCodebaseBeforeDiscovery(codebase));
    const workflowCwd = conversation.cwd ?? codebase.default_cwd;
    // Outside the discovery catch: a config that fails to load fails the turn,
    // as it does for a run start, instead of listing no repository workflows.
    const loadedConfig = await loadConfig(workflowCwd);
    config = loadedConfig;
    const sourceRoots = await repositorySourceRoots(workflowCwd, loadedConfig);
    if (sourceRoots !== undefined) {
      try {
        const repoResult = await discoverWorkflowsWithConfig(workflowCwd, loadConfig, sourceRoots);
        const workflowMap = new Map(workflows.map(w => [w.workflow.name, w]));
        for (const rw of repoResult.workflows) {
          workflowMap.set(rw.workflow.name, rw);
        }
        workflows = Array.from(workflowMap.values());
        allErrors.push(...repoResult.errors);
      } catch (error) {
        getLog().warn({ err: error as Error }, 'repo_workflow_discovery_failed');
        tellOperator(
          `The project's workflows could not be listed, so chat cannot start them: ${(error as Error).message}`
        );
      }
    }
  }

  return { workflows, errors: allErrors, syncResult, syncError, config, codebase, remote };
}

/**
 * The workflow `name` as project `codebaseId` has it now, for the notices of a start: the turn's
 * own list is of the conversation's current project, which a start may leave. Undefined when
 * there is none or it cannot be read; the start then goes on without notices and gives its own
 * refusal.
 */
export async function projectWorkflow(
  codebaseId: string,
  name: string
): Promise<WorkflowWithSource | undefined> {
  try {
    const codebase = await codebaseDb.getCodebase(codebaseId);
    if (codebase === null) return undefined;
    const { workflows } = await discoverWorkflowsWithConfig(codebase.default_cwd, loadConfig);
    return workflows.find(({ workflow }) => workflow.name === name);
  } catch (error) {
    getLog().warn({ err: error as Error, codebaseId }, 'start_notice_discovery_failed');
    return undefined;
  }
}

/**
 * Where the repository's workflows are read: the authoring repo, rather than a copy of its
 * `.archon` in this worktree, under that repo's own source settings, as a started run reads
 * them. `config` is `cwd`'s, which governs everything else. Undefined, with a warning, when
 * the authoring repo cannot be told. Its config failing to load is thrown: it fails the turn,
 * as `cwd`'s does.
 */
async function repositorySourceRoots(
  cwd: string,
  config: MergedConfig
): Promise<LiveWorkflowSourceRoots | undefined> {
  let sourceRoot: string | undefined;
  try {
    sourceRoot = await resolveWorkflowSourceRoot(cwd);
  } catch (error) {
    getLog().warn({ err: error as Error }, 'repo_workflow_discovery_failed');
    tellOperator(
      `The project's workflows could not be listed, so chat cannot start them: ${(error as Error).message}`
    );
    return undefined;
  }
  return sourceRoot === undefined
    ? liveSourceRoots(cwd, workflowSourceConfigFrom(config))
    : liveSourceRoots(sourceRoot, workflowSourceConfigFrom(await loadConfig(sourceRoot)));
}

async function syncCodebaseBeforeDiscovery(
  codebase: Codebase
): Promise<Pick<DiscoverResult, 'syncResult' | 'syncError' | 'remote'>> {
  let syncResult: WorkspaceSyncResult | undefined;
  let syncError: string | undefined;
  let remote: string | undefined;
  // Sync canonical source with remote before the AI reads codebase state.
  // This path must remain non-destructive: users and agents can write to source/.
  // Non-fatal: if fetch fails (network, no remote), proceed with local state.
  // Folder projects leave git synchronization to the user and agent.
  if (codebase.kind === 'folder') {
    getLog().debug(
      { codebaseId: codebase.id, path: codebase.default_cwd },
      'workspace.sync_skipped_folder_project'
    );
  } else {
    try {
      // Resolve the git remote: explicit repo config wins, otherwise
      // auto-detect ('origin' if present, else the sole remote).
      const repoPath = toRepoPath(codebase.default_cwd);
      const repoConf = await loadRepoConfig(codebase.default_cwd);
      remote = repoConf.worktree?.remote ?? (await getDefaultRemote(repoPath)) ?? undefined;
      syncResult = await syncWorkspace(
        repoPath,
        codebase.default_branch ? toBranchName(codebase.default_branch) : undefined,
        { remote }
      );
      getLog().debug(
        {
          codebaseId: codebase.id,
          repoPath: codebase.default_cwd,
          remote,
          ...syncResult,
        },
        'workspace.sync_completed'
      );
    } catch (err) {
      const error = err as Error;
      syncError = error.message;
      getLog().warn({ err: error, codebaseId: codebase.id }, 'workspace.sync_failed');
      tellOperator(`The project could not be brought up to date with its remote: ${error.message}`);
    }
  }
  return { syncResult, syncError, remote };
}

/**
 * Emit workspace sync status only when something noteworthy happened
 * (HEAD moved or sync failed). Skip the "up to date" case to avoid noise.
 */
export async function reportWorkspaceSync(
  platform: IPlatformAdapter,
  conversationId: string,
  sync: Pick<DiscoverResult, 'syncResult' | 'syncError' | 'remote'>
): Promise<void> {
  const { syncResult, syncError, remote: syncRemote } = sync;
  if (syncError && platform.sendStructuredEvent) {
    await platform.sendStructuredEvent(conversationId, {
      type: 'system_status',
      content: 'Sync failed \u2014 using local state',
    });
  } else if (syncResult?.state === 'diverged' && platform.sendStructuredEvent) {
    await platform.sendStructuredEvent(conversationId, {
      type: 'system_status',
      content: `Local source/ has diverged from ${syncRemote ?? 'origin'}/${syncResult.branch} \u2014 manual merge or rebase needed`,
    });
  } else if (
    syncResult?.state === 'in_sync' &&
    syncResult.updated &&
    platform.sendStructuredEvent
  ) {
    await platform.sendStructuredEvent(conversationId, {
      type: 'system_status',
      content: `Fast-forwarded to ${syncRemote ?? 'origin'}/${syncResult.branch} \u2014 ${syncResult.previousHead} \u2192 ${syncResult.newHead}`,
    });
  }
}

/** Build workflow context for follow-up awareness. */
export async function loadWorkflowResultContext(
  conversation: Conversation,
  conversationId: string
): Promise<string | undefined> {
  let workflowContext: string | undefined;
  try {
    const recentResultMessages = await messageDb.getRecentWorkflowResultMessages(
      conversation.id,
      3
    );
    if (recentResultMessages.length > 0) {
      const workflowResults: WorkflowResultContext[] = recentResultMessages.map(msg => {
        const { workflowResult } = normalizeMetadata(msg.metadata, { messageId: msg.id }) as {
          workflowResult?: { workflowName?: string; runId?: string };
        };
        return {
          workflowName: workflowResult?.workflowName ?? 'unknown',
          runId: workflowResult?.runId ?? 'unknown',
          summary: msg.content,
        };
      });
      workflowContext = formatWorkflowContextSection(workflowResults);
    }
  } catch (error) {
    getLog().warn(
      { err: error as Error, conversationId },
      'orchestrator.workflow_context_fetch_failed'
    );
    tellOperator(
      `The results of earlier runs could not be read, so the assistant does not see them: ${(error as Error).message}`
    );
    // Non-critical — continue without context
  }
  return workflowContext;
}

// A run paused in this conversation is CONTEXT for the agent, not a branch in
// the router (#2565). The agent reads the pause alongside the message and answers
// it (or doesn't) through the route it already has: the `attentionAnswer` operation tool, or
// the CLI. Best-effort: getPausedWorkflowRun swallows DB errors and returns null, and a missing
// section only means the agent isn't told.
export async function loadPausedGateContext(
  platform: IPlatformAdapter,
  conversation: Conversation,
  conversationId: string,
  /** The attention queue the host's operator tools read, which says what the run needs. */
  host: { readonly queue: RunNeedsSource }
): Promise<string | undefined> {
  const pausedGateRun = await workflowDb.getPausedWorkflowRun(
    conversation.id,
    conversation.codebase_id ?? undefined
  );
  const pausedGateContext = pausedGateRun
    ? formatPausedGateSection({
        run: pausedGateRun,
        surface: platform,
        needs: await readRunNeeds(host.queue, pausedGateRun),
      }) || undefined
    : undefined;
  if (pausedGateContext !== undefined) {
    getLog().info(
      {
        conversationId,
        workflowRunId: pausedGateRun?.id,
        workflowName: pausedGateRun?.workflow_name,
      },
      'orchestrator.paused_gate_context_injected'
    );
  }
  return pausedGateContext;
}

/** Build the user-facing prompt with message and optional contexts */
export function buildFullPrompt(
  message: string,
  issueContext: string | undefined,
  threadContext: string | undefined,
  attachedFiles?: AttachedFile[],
  workflowContext?: string,
  pausedGateContext?: string
): string {
  const contextSuffix = issueContext ? '\n\n---\n\n## Additional Context\n\n' + issueContext : '';

  const fileSuffix =
    attachedFiles && attachedFiles.length > 0
      ? '\n\n---\n\n## Attached Files\n\nThe user has uploaded the following files. Use your file reading tools (Read, View) to access them:\n\n' +
        attachedFiles
          .map(f => `- ${f.name} (${f.mimeType}, ${String(f.size)} bytes): ${f.path}`)
          .join('\n') +
        '\n\nThese copies are deleted when your reply ends, so do not pass their paths to a run. A run you start with the `runStart` tool gets its own copies and is told where they are. A run started any other way gets none.'
      : '';

  const workflowContextSuffix = workflowContext ? '\n\n---\n\n' + workflowContext : '';
  // Placed LAST of the context blocks, immediately before the user's message —
  // the gate is the thing the message is most likely answering (#2565).
  const gateSuffix = pausedGateContext ? '\n\n---\n\n' + pausedGateContext : '';

  if (threadContext) {
    return (
      '## Thread Context (previous messages)\n\n' +
      threadContext +
      workflowContextSuffix +
      gateSuffix +
      '\n\n---\n\n## Current Request\n\n' +
      message +
      contextSuffix +
      fileSuffix
    );
  }

  return (
    workflowContextSuffix +
    gateSuffix +
    '\n\n---\n\n## User Message\n\n' +
    message +
    contextSuffix +
    fileSuffix
  );
}

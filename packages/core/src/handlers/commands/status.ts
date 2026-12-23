import { isAbsolute } from 'node:path';
import { getCurrentBranch, listChildRepos, toRepoPath } from '@archon/git';
import { parseGitRemote } from '@archon/paths/git-remote';
import { spellRunCommand, type WorkflowCommandSurface } from '@archon/workflows/deps';
import type { Codebase, CommandReply, Conversation } from '../../types';
import * as codebaseDb from '../../db/codebases';
import { sqlState } from '../../db/sql-state';
import * as sessionDb from '../../db/sessions';
import * as isolationEnvDb from '../../db/isolation-environments';
import * as workflowDb from '../../db/workflows';
import { getWorktreeStatusBreakdown } from '../../services/cleanup-service';
import { statusDiagnostic } from '../../services/cleanup/status-diagnostic';
import { getLog } from './log';
import type { ReplyText } from '../../utils/public-message';

/** Elapsed times of a workflow run, derived from its stored timestamps. */
interface WorkflowTimingInfo {
  durationMin: number;
  durationSec: number;
  lastActivitySec: number;
}

/**
 * Elapsed times of a workflow run. Clamped at zero so clock skew between the
 * writer and this process never prints a negative duration.
 */
function calculateWorkflowTiming(workflow: {
  started_at: Date;
  last_activity_at: Date | null;
}): WorkflowTimingInfo {
  const now = Date.now();
  const durationMs = Math.max(0, now - workflow.started_at.getTime());
  const lastActivityMs = Math.max(
    0,
    now - (workflow.last_activity_at ?? workflow.started_at).getTime()
  );
  return {
    durationMin: Math.floor(durationMs / 60000),
    durationSec: Math.floor((durationMs % 60000) / 1000),
    lastActivitySec: Math.floor((lastActivityMs % 60000) / 1000),
  };
}

/**
 * The branch label of a checkout: its branch name, 'detached HEAD', or
 * 'unknown' when git cannot read it. Never throws.
 */
async function branchLabel(repoPath: string): Promise<string> {
  try {
    return (await getCurrentBranch(toRepoPath(repoPath))) ?? 'detached HEAD';
  } catch (error) {
    getLog().debug({ err: error, repoPath }, 'get_branch_failed');
    return 'unknown';
  }
}

/**
 * Format a folder project's contained git repos for status display.
 * Truncates the visible list at 10 and appends a "(+N more)" count.
 */
function formatChildRepos(childRepos: string[]): string {
  const MAX_SHOWN = 10;
  const shown = childRepos.slice(0, MAX_SHOWN);
  const remaining = childRepos.length - shown.length;
  const suffix = remaining > 0 ? `, … (+${String(remaining)} more)` : '';
  return `Contains ${String(childRepos.length)} git repo${childRepos.length === 1 ? '' : 's'}: ${shown.join(', ')}${suffix}`;
}

/**
 * Format repository context for user-facing display.
 * Shows "owner/repo @ branch" instead of filesystem paths.
 *
 * @returns Formatted context string. Never throws - falls back gracefully on errors.
 */
async function formatRepoContext(
  codebase: { name: string; default_cwd: string; kind?: 'repo' | 'folder' } | null,
  isolationEnvId: string | null
): Promise<string> {
  if (!codebase) {
    return 'No codebase configured';
  }

  if (codebase.kind === 'folder') {
    return `${codebase.name} (folder — runs in place)`;
  }

  // If in a worktree, use the worktree's branch name from database
  if (isolationEnvId) {
    try {
      const env = await isolationEnvDb.getById(isolationEnvId);
      if (env?.branch_name) {
        return `${codebase.name} @ ${env.branch_name} (worktree)`;
      }
      // Log data integrity issue - isolation_env_id exists but record missing or incomplete
      getLog().warn(
        { isolationEnvId, found: !!env, hasBranchName: !!env?.branch_name },
        'isolation_env_incomplete'
      );
      // Fallthrough to git branch detection
    } catch (error) {
      getLog().error({ err: error, isolationEnvId }, 'isolation_env_lookup_failed');
      // Fallthrough to git branch detection on DB error
    }
  }

  // Not in worktree or worktree lookup failed - get branch from git
  const branchName = await branchLabel(codebase.default_cwd);
  return `${codebase.name} @ ${branchName}`;
}

/** `/status`: the registered projects, this conversation's context, its active run and worktrees. */
export async function handleStatusCommand(
  conversation: Conversation,
  surface: WorkflowCommandSurface
): Promise<CommandReply> {
  const header = `## Orchestrator Status\n\n**Platform**: ${conversation.platform_type}\n**AI Assistant**: ${conversation.ai_assistant_type}`;
  const projects = await registeredProjectsSection();

  // Show conversation context
  const codebase = conversation.codebase_id
    ? await codebaseDb.getCodebase(conversation.codebase_id)
    : null;
  const context = await conversationContextSection(conversation, codebase);

  const session = await sessionDb.getActiveSession(conversation.id);
  const sessionText = session?.id ? `\nActive Session: ${session.id.slice(0, 8)}...` : '';

  const activeWorkflow = await activeWorkflowSection(conversation, surface);

  // Add worktree breakdown if codebase is configured. Folder projects run in
  // place and have no worktrees — skip the breakdown entirely.
  const worktrees =
    codebase && codebase.kind !== 'folder' ? await worktreeSection(codebase) : '';

  return {
    success: true,
    message: header + projects + context.message + sessionText + activeWorkflow + worktrees,
    publicMessage:
      header +
      projects +
      (context.publicMessage ?? context.message) +
      sessionText +
      activeWorkflow +
      worktrees,
  };
}

/** The host a project's remote names; the rest of a stored remote can embed credentials. */
function repositoryIdentity(remote: string): string {
  const parsed = parseGitRemote(remote);
  if (parsed.kind === 'unrecognized')
    return isAbsolute(remote) ? 'local repository' : 'repository identity unavailable';
  if (parsed.kind === 'git' && parsed.remote.form === 'file') return 'local repository';
  return parsed.remote.host;
}

async function registeredProjectsSection(): Promise<string> {
  const allCodebases = await codebaseDb.listCodebaseClaims();
  if (allCodebases.length === 0)
    return '\n\n## Registered Projects\nNone — ask the orchestrator to add a project.';
  let msg = `\n\n## Registered Projects (${String(allCodebases.length)})\n`;
  for (const cb of allCodebases) {
    const urlSuffix = cb.repository_url ? ` (${repositoryIdentity(cb.repository_url)})` : '';
    msg += `- ${cb.name}${urlSuffix}\n`;
  }
  return msg;
}

async function conversationContextSection(
  conversation: Conversation,
  codebase: Codebase | null
): Promise<ReplyText> {
  if (!codebase?.name)
    return {
      message: '\n\n## Conversation Context\n- Project: None — orchestrator will route as needed',
    };
  const repoContext = await formatRepoContext(codebase, conversation.isolation_env_id);
  // conversation.cwd is an explicit runtime override (set when a workflow run
  // binds this conversation to its worktree); when unset, the registered project root is the
  // effective working directory. Same fallback as the /workflow commands.
  const effectiveCwd = conversation.cwd ?? codebase.default_cwd;
  const base = `\n\n## Conversation Context\n- Project: ${repoContext}`;
  let suffix = '';
  // For a folder project, surface the git repos contained under its root.
  if (codebase.kind === 'folder') {
    const childRepos = await listChildRepos(codebase.default_cwd);
    if (childRepos.length > 0) {
      suffix = `\n- ${formatChildRepos(childRepos)}`;
    }
  }
  return {
    message: `${base}\n- Working Directory: ${effectiveCwd}${suffix}`,
    publicMessage: `${base}${suffix}`,
  };
}

async function activeWorkflowSection(
  conversation: Conversation,
  surface: WorkflowCommandSurface
): Promise<string> {
  let msg = '';
  try {
    const activeWorkflow = await workflowDb.getActiveWorkflowRun(
      conversation.id,
      conversation.codebase_id ?? undefined
    );
    if (activeWorkflow) {
      const timing = calculateWorkflowTiming(activeWorkflow);

      msg += `\n\nActive Workflow: \`${activeWorkflow.workflow_name}\``;
      msg += `\n  ID: ${activeWorkflow.id.slice(0, 8)}`;
      msg += `\n  Duration: ${timing.durationMin}m ${timing.durationSec}s`;
      msg += `\n  Last activity: ${timing.lastActivitySec}s ago`;
      msg += `\n  Cancel: \`${spellRunCommand(surface, 'cancel', activeWorkflow.id)}\``;
    }
  } catch (error) {
    // Don't fail status if workflow query fails
    const err = error as Error;
    getLog().error({ err, conversationId: conversation.id }, 'cmd.workflow_status_query_failed');
  }
  return msg;
}

async function worktreeSection(codebase: Codebase): Promise<string> {
  let msg = '';
  try {
    const breakdown = await getWorktreeStatusBreakdown(codebase.id, codebase.default_cwd);
    msg += `\n\nWorktrees: ${String(breakdown.total)} total`;
    if (breakdown.classificationUnavailable) {
      return `${msg}\n  • Merge/stale classification unavailable (base ref resolution failed: ${breakdown.classificationUnavailable.reason})`;
    }
    if (breakdown.merged > 0 || breakdown.stale > 0 || breakdown.inspectionFailedEnvs.length > 0) {
      if (breakdown.merged > 0) {
        msg += `\n  • ${String(breakdown.merged)} integrated into base (cleanup checks PR coverage and blockers)`;
      }
      if (breakdown.stale > 0) {
        msg += `\n  • ${String(breakdown.stale)} stale (14+ days inactive)`;
      }
      msg += `\n  • ${String(breakdown.active)} active`;
    }
    for (const env of breakdown.inspectionFailedEnvs) {
      msg += `\n  • ${env.branchName}: merge inspection failed (${env.errors.join('; ')})`;
    }
    for (const env of breakdown.activeEnvs) {
      if (env.reason) msg += `\n  • ${env.branchName}: ${env.reason}`;
    }
  } catch (error) {
    getLog().error(
      { reason: statusDiagnostic(error), code: sqlState(error), codebaseId: codebase.id },
      'cmd.worktree_breakdown_failed'
    );
    return '\n\nWorktrees: inventory unavailable (count unknown)';
  }
  return msg;
}

/**
 * Chat project commands: /remove-project, /setproject and /detach-project. A project is
 * registered, moved and removed through the `projectAdd`, `projectMove` and `projectRemove`
 * operations.
 */
import type { WorkflowCommandSurface } from '@archon/workflows/deps';
import type { IPlatformAdapter, Conversation } from '../types';
import * as db from '../db/conversations';
import * as codebaseDb from '../db/codebases';
import * as sessionDb from '../db/sessions';
import { invokeOperation } from '../operations/operation';
import { operatorOperations, type OperatorDeps } from '../operations/operator-operations';
import { UserLookupFailedError, type RunActor } from '../operations/run-authorization';
import { getLog } from './agent-log';
import { defaultCwdProblem } from '../utils/codebase-path';
import { parseSlashCommand } from '../utils/command-args';
import { resolveProjectReference } from '../services/project-reference';
import { chatWriters } from './chat-writers';

/**
 * How a chat user registers a project: the assistant does it with its `projectAdd` tool, or
 * the user runs the CLI. A reply names the way, not the tool, which the user cannot call.
 */
export const REGISTER_PROJECT_HINT =
  'ask the assistant to register its directory, or run `archon project add --path <dir>`';

/**
 * Handle /remove-project command: runs the `projectRemove` operation, which owns who may remove
 * a project, which one the words name and every refusal. The words are the project's id or
 * name, quoted or not.
 */
export async function handleRemoveProject(
  message: string,
  conversation: Pick<Conversation, 'id' | 'platform_type'>,
  actor: RunActor,
  operatorDeps: OperatorDeps
): Promise<string> {
  const project = parseSlashCommand(message).args.join(' ');
  if (!project) return 'Usage: /remove-project <id|name>';
  try {
    const outcome = await invokeOperation(
      operatorOperations.projectRemove,
      operatorDeps,
      { project },
      actor,
      conversation.platform_type
    );
    if (!outcome.ok) {
      getLog().warn(
        { conversationId: conversation.id, refusal: outcome.refusal.code },
        'project.remove_refused'
      );
      return outcome.refusal.message;
    }
    const { removed } = outcome.result;
    getLog().info({ name: removed.name, id: removed.id }, 'project.remove_completed');
    return `Project "${removed.name}" removed.`;
  } catch (error) {
    if (!(error instanceof UserLookupFailedError)) throw error;
    getLog().error({ err: error.cause }, 'project.remove_caller_lookup_failed');
    return error.message;
  }
}

/**
 * Handle /setproject command. Four effects:
 * 1. Binds the conversation to the resolved codebase (writes `codebase_id`).
 * 2. Clears `cwd` — the project root remains codebase.default_cwd;
 *    conversation.cwd is only an explicit runtime override.
 * 3. Clears `isolation_env_id` — the old project's worktree no longer applies.
 * 4. Deactivates the active AI session ('project-changed'), so the next
 *    message starts fresh in the new project's context.
 * The argument is a project id or exact name (resolveProjectReference); a name
 * two projects share, or a project whose stored path is not absolute, is refused. Updates by the DB primary key
 * (conversation.id), never the platform conversation id.
 *
 * On a surface with `projectChoice` no later message reads this conversation, so the command
 * refuses before any write instead of reporting a choice that has no effect.
 */
export async function handleSetProject(
  message: string,
  conversation: Conversation,
  surface: WorkflowCommandSurface
): Promise<string> {
  if (surface.projectChoice !== undefined) {
    return `\`/setproject\` cannot choose a project here, and nothing was changed. ${surface.projectChoice}`;
  }
  const { args } = parseSlashCommand(message);
  if (args.length < 1) {
    return 'Usage: /setproject <id|name>';
  }

  const projectName = args.join(' ');
  const codebases = await codebaseDb.listCodebaseClaims();

  const reference = resolveProjectReference(codebases, projectName);
  if (reference.kind === 'not_found') {
    const available = codebases.map(c => c.name).join(', ');
    return available
      ? `Project "${projectName}" not found.\nRegistered projects: ${available}`
      : `Project "${projectName}" not found. No projects registered — to register one, ${REGISTER_PROJECT_HINT}.`;
  }
  if (reference.kind === 'ambiguous') {
    const lines = reference.candidates.map(c => `  - ${c.id} (${c.default_cwd})`).join('\n');
    return `Project name "${projectName}" is shared by more than one project:\n${lines}\nUse /setproject <id> to pick one.`;
  }
  const codebase = reference.project;
  const problem = defaultCwdProblem(codebase.default_cwd, codebase.name);
  if (problem) return problem.message;

  // Deactivate the old session BEFORE rebinding the conversation: if either
  // session step throws, the switch aborts with the conversation untouched
  // (next message just starts a fresh session in the OLD project). The reverse
  // order would leave a rebound conversation with the old project's session
  // still active — resuming old-project context under the new project's cwd.
  const session = await sessionDb.getActiveSession(conversation.id);
  if (session) {
    await chatWriters.deactivateSession(session.id, 'setproject');
  }

  // Intentionally non-destructive: clearing isolation_env_id detaches the
  // conversation from its worktree WITHOUT destroying it — the worktree may
  // hold uncommitted work and the user may switch back (project-switch is not
  // terminal, unlike conversation-closed). The env row stays active until
  // `archon isolation cleanup --days <n>|--merged` or the periodic isolation cleanup reaps it; we
  // surface that to the user below instead of tearing it down.
  const detachedWorktree = conversation.isolation_env_id !== null;
  await chatWriters.selectConversationProject(conversation.id, codebase.id, 'clear');
  if (detachedWorktree) {
    getLog().info(
      { conversationId: conversation.id, isolationEnvId: conversation.isolation_env_id },
      'project.set_worktree_detached'
    );
  }

  getLog().info(
    { conversationId: conversation.id, projectName: codebase.name, codebaseId: codebase.id },
    'project.set_completed'
  );
  // Cleanup tools that operate on the environments table directly are the
  // remedies: this conversation no longer names the worktree.
  const note = detachedWorktree
    ? '\n\nNote: the previous worktree was detached but left in place — clean it up with `archon isolation cleanup --days <n>` once it is stale, `archon isolation cleanup --merged` once it is merged, or from the project’s Environments list in the web UI.'
    : '';
  return `Project set to **${codebase.name}**\nWorking directory: ${codebase.default_cwd}${note}`;
}

export async function handleDetachProject(
  platform: IPlatformAdapter,
  platformId: string,
  args: string[],
  parentPlatformId?: string
): Promise<string> {
  if (args.length !== 1 || !args[0].trim()) {
    return 'Usage: /detach-project "<current-project-name>". Supply the exact project name; quote names containing spaces.';
  }
  if (!platform.capabilities.canDetachProject) {
    return 'Project detachment is not supported on this conversation surface.';
  }
  const conversation = await db.getConversationByPlatformId(platform.getPlatformType(), platformId);
  if (!conversation) return 'Cannot detach: this conversation does not exist.';
  const result = await chatWriters.detachConversationProject({
    conversationId: conversation.id,
    projectName: args[0],
    platformType: platform.getPlatformType(),
    parentPlatformId,
  });
  switch (result.status) {
    case 'detached':
      return `This conversation is now neutral. Project "${result.projectName}" remains registered and available to other conversations.`;
    case 'blocked': {
      const blockers = result.runs.map(run => `- Run ${run.id}: ${run.status}`);
      if (result.environmentId !== null)
        blockers.push(`- Attached environment: ${result.environmentId}`);
      return `Cannot detach while this conversation owns work or an environment:\n${blockers.join('\n')}\nResolve runs through the CLI (\`archon workflow cancel --run <run-id>\` or \`archon workflow abandon --run <run-id>\`) or the Web UI run controls, and clean the environment through the existing isolation controls before retrying. Nothing was cancelled or removed.`;
    }
    case 'refused':
      switch (result.reason) {
        case 'parent-bound':
          return 'Cannot detach this child conversation: it would inherit its bound parent project on the next message.';
        case 'parent-changed':
          return 'Cannot detach: the parent conversation changed during validation. Retry the command.';
        case 'neutral':
          return 'This conversation is already neutral.';
        case 'name':
          return 'Cannot detach: supply the exact, unambiguous name of the project currently bound to this conversation.';
      }
  }
}

/**
 * Chat project commands: /remove-project, /setproject and /detach-project. A project is
 * registered and moved through the `projectAdd` and `projectMove` operations.
 */
import type { WorkflowCommandSurface } from '@archon/workflows/deps';
import type { IPlatformAdapter, Conversation } from '../types';
import * as db from '../db/conversations';
import * as codebaseDb from '../db/codebases';
import * as sessionDb from '../db/sessions';
import { deleteProject, projectRemovalRefusalOf } from '../operations/project-delete';
import { adminOnlyRefusal } from '../operations/operation';
import { operatorDeclarations } from '../operations/operator-declarations';
import { adminMay, UserLookupFailedError, type RunActor } from '../operations/run-authorization';
import * as userDb from '../db/users';
import { getLog } from './agent-log';
import { defaultCwdProblem } from '../utils/codebase-path';
import { parseSlashCommand } from '../utils/command-args';
import { resolveProjectReference } from '../services/project-reference';
import { chatWriters } from './chat-writers';
import { formatPublicFailure, type ReplyText } from '../utils/public-message';
import { toError } from '../utils/error';

/**
 * How a chat user registers a project: the assistant does it with its `projectAdd` tool, or
 * the user runs the CLI. A reply names the way, not the tool, which the user cannot call.
 */
export const REGISTER_PROJECT_HINT =
  'ask the assistant to register its directory, or run `archon project add --path <dir>`';

/** The refusal for a name more than one project shares; `remedy` is how to name one by id. */
function sharedNameReply(
  projectName: string,
  candidates: readonly { id: string; path: string }[],
  remedy: string
): ReplyText {
  const listing = (lines: string[]): string =>
    `Project name "${projectName}" is shared by more than one project:\n${lines.join('\n')}\n${remedy}`;
  return {
    message: listing(candidates.map(c => `  - ${c.id} (${c.path})`)),
    publicMessage: listing(candidates.map(c => `  - ${c.id}`)),
  };
}

/**
 * Handle /remove-project command: deletes a project and its worktrees (deleteProject),
 * refusing while something holds one of them. Only the operator or an admin may, as the
 * `projectRemove` operation declares and the operator table checks.
 */
export async function handleRemoveProject(message: string, actor: RunActor): Promise<ReplyText> {
  const { args } = parseSlashCommand(message);
  if (args.length < 1) {
    return { message: 'Usage: /remove-project <id|name>' };
  }
  try {
    if (!(await adminMay(actor, userDb.getUserById)))
      return { message: adminOnlyRefusal(operatorDeclarations.projectRemove).message };
  } catch (error) {
    if (error instanceof UserLookupFailedError) {
      getLog().error({ err: error.cause }, 'project.remove_caller_lookup_failed');
      return { message: error.message };
    }
    throw error;
  }

  const projectName = args[0];

  const reference = resolveProjectReference(
    await codebaseDb.listCodebaseRegistrations(),
    projectName
  );
  if (reference.kind === 'not_found') return { message: `Project "${projectName}" not found.` };
  if (reference.kind === 'ambiguous')
    return sharedNameReply(
      projectName,
      reference.candidates.map(c => ({ id: c.id, path: c.stored_default_cwd })),
      'Name one by id: /remove-project <id>'
    );
  const codebase = reference.project;

  try {
    await deleteProject({
      id: codebase.id,
      name: codebase.name,
      default_cwd: codebase.stored_default_cwd,
    });
  } catch (error) {
    const refusal = projectRemovalRefusalOf(error);
    if (!refusal) throw error;
    const err = toError(error);
    getLog().warn({ err, id: codebase.id, kind: refusal.kind }, 'project.remove_refused');
    return {
      message: refusal.message,
      // Also true when only the clone stayed behind.
      publicMessage: formatPublicFailure(
        err,
        `Removing project "${codebase.name}" did not finish.`
      ),
    };
  }
  getLog().info({ name: codebase.name, id: codebase.id }, 'project.remove_completed');
  const removed = `Project "${codebase.name}" removed.`;
  return {
    message: `${removed}\nPath was: ${codebase.stored_default_cwd}`,
    publicMessage: removed,
  };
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
): Promise<ReplyText> {
  if (surface.projectChoice !== undefined) {
    return {
      message: `\`/setproject\` cannot choose a project here, and nothing was changed. ${surface.projectChoice}`,
    };
  }
  const { args } = parseSlashCommand(message);
  if (args.length < 1) {
    return { message: 'Usage: /setproject <id|name>' };
  }

  const projectName = args.join(' ');
  const codebases = await codebaseDb.listCodebaseClaims();

  const reference = resolveProjectReference(codebases, projectName);
  if (reference.kind === 'not_found') {
    const available = codebases.map(c => c.name).join(', ');
    return {
      message: available
        ? `Project "${projectName}" not found.\nRegistered projects: ${available}`
        : `Project "${projectName}" not found. No projects registered — to register one, ${REGISTER_PROJECT_HINT}.`,
    };
  }
  if (reference.kind === 'ambiguous') {
    return sharedNameReply(
      projectName,
      reference.candidates.map(c => ({ id: c.id, path: c.default_cwd })),
      'Use /setproject <id> to pick one.'
    );
  }
  const codebase = reference.project;
  const problem = defaultCwdProblem(codebase.default_cwd, codebase.name);
  if (problem) return { message: problem.message, publicMessage: problem.publicMessage };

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
  const bound = `Project set to **${codebase.name}**`;
  // Cleanup tools that operate on the environments table directly are the
  // remedies: this conversation no longer names the worktree.
  const note = detachedWorktree
    ? '\n\nNote: the previous worktree was detached but left in place — clean it up with `archon isolation cleanup --days <n>` once it is stale, `archon isolation cleanup --merged` once it is merged, or from the project’s Environments list in the web UI.'
    : '';
  return {
    message: `${bound}\nWorking directory: ${codebase.default_cwd}${note}`,
    publicMessage: `${bound}${note}`,
  };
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

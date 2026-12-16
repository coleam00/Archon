/**
 * Chat project commands: /update-project, /remove-project, /setproject and
 * /detach-project. Update is the chat writer of `default_cwd`; a project is
 * registered through the `projectAdd` operation.
 */
import { existsSync } from 'fs';
import { isAbsolute } from 'node:path';
import { canonicalPath } from '@archon/paths/canonical-path';
import type { IPlatformAdapter, Conversation } from '../types';
import * as db from '../db/conversations';
import * as codebaseDb from '../db/codebases';
import * as sessionDb from '../db/sessions';
import { deleteProject, projectRemovalRefusalOf } from '../operations/project-delete';
import { adminOnlyRefusal } from '../operations/operation';
import { operatorDeclarations } from '../operations/operator-declarations';
import { adminMay, UserLookupFailedError, type RunActor } from '../operations/run-authorization';
import * as userDb from '../db/users';
import { decideLocalProject } from '../handlers/register-local-project';
import { toError } from '../utils/error';
import { getLog } from './agent-log';
import { parseSlashCommand } from '../utils/command-args';
import { resolveProjectReference } from '../services/project-reference';
import { chatWriters } from './chat-writers';

/**
 * How a chat user registers a project: the assistant does it with its `projectAdd` tool, or
 * the user runs the CLI. A reply names the way, not the tool, which the user cannot call.
 */
export const REGISTER_PROJECT_HINT =
  'ask the assistant to register its directory, or run `archon project add --path <dir>`';

/** The refusal /update-project and /remove-project give for a name more than one project shares. */
function ambiguousRegistration(
  projectName: string,
  candidates: readonly { id: string; stored_default_cwd: string }[],
  usage: string
): string {
  const lines = candidates.map(c => `  - ${c.id} (${c.stored_default_cwd})`).join('\n');
  return `Project name "${projectName}" is shared by more than one project:\n${lines}\nName one by id: ${usage}`;
}

/**
 * Handle /update-project command.
 * Updates the path for an existing registered project.
 */
export async function handleUpdateProject(message: string): Promise<string> {
  const { args } = parseSlashCommand(message);
  if (args.length < 2) {
    return 'Usage: /update-project <id|name> <new-path>';
  }

  const [projectName, ...pathParts] = args;
  const suppliedPath = pathParts.join(' ');

  // A repointed project has to land on the same canonical form the lookups ask
  // for, exactly like a freshly registered one — storing the raw argument here
  // wrote a `default_cwd` no reader could match (#2927). Canonicalize before
  // validating, so the path checked is the path stored and a chat-supplied
  // `~/work` resolves (chat input gets no shell expansion).
  const newPath = await canonicalPath(suppliedPath);

  if (!existsSync(newPath)) {
    return `Path does not exist: ${newPath}`;
  }

  const reference = resolveProjectReference(
    await codebaseDb.listCodebaseRegistrations(),
    projectName
  );
  if (reference.kind === 'not_found')
    return `Project "${projectName}" not found. To register it, ${REGISTER_PROJECT_HINT}.`;
  if (reference.kind === 'ambiguous')
    return ambiguousRegistration(
      projectName,
      reference.candidates,
      '/update-project <id> <new-path>'
    );
  const codebase = reference.project;
  if (!isAbsolute(codebase.stored_default_cwd)) return repairLegacyRegistration(codebase, newPath);

  try {
    await chatWriters.updateProject(codebase, { default_cwd: newPath });
  } catch (err) {
    getLog().warn({ err: err as Error, codebaseId: codebase.id, newPath }, 'project.update_failed');
    // Row gone (deleted between the fetch above and the UPDATE) is the only
    // case where "removed" is the honest answer; anything else is an
    // operational DB failure and should say so instead of blaming data state.
    if (err instanceof codebaseDb.CodebaseNotFoundError) {
      return `Project "${codebase.name}" could not be updated — it appears to have been removed. To register it again, ${REGISTER_PROJECT_HINT}.`;
    }
    return `Project "${codebase.name}" could not be updated — database error. Please try again.`;
  }
  getLog().info(
    { name: codebase.name, oldPath: codebase.stored_default_cwd, newPath, id: codebase.id },
    'project.update_completed'
  );
  return `Project "${codebase.name}" updated.\nOld path: ${codebase.stored_default_cwd}\nNew path: ${newPath}`;
}

/**
 * Re-root a row an older version stored with a relative path, keeping its kind. The
 * destination goes through registration's own decision, so a repair never puts a second
 * project on a checkout another project already holds, and the write refuses a path that
 * would move the project's Archon storage or worktrees.
 */
async function repairLegacyRegistration(
  codebase: codebaseDb.CodebaseRegistration,
  path: string
): Promise<string> {
  const { name } = codebase;
  try {
    const decision = await decideLocalProject(codebaseDb, path, {
      folder: codebase.kind === 'folder',
      mode: 'write',
    });
    if (decision.kind === 'not_a_repository')
      return `Not a git repository: ${decision.path}. "${name}" is a repository project; nothing was changed.`;
    if (decision.kind === 'held')
      return (
        `Project "${decision.codebase.name}" already holds ${decision.codebase.default_cwd}, so "${name}" was not moved there. ` +
        `Remove one of the two projects, or point "${name}" at a path no project holds.`
      );
    const { target } = decision;
    await chatWriters.repairProjectRegistration(codebase.id, {
      default_cwd: target.path,
      kind: target.kind,
    });
    getLog().info(
      { name, oldPath: codebase.stored_default_cwd, newPath: target.path, id: codebase.id },
      'project.repair_completed'
    );
    return `Project "${name}" repaired.\nOld path: ${codebase.stored_default_cwd}\nNew path: ${target.path}`;
  } catch (error) {
    getLog().warn({ err: toError(error), codebaseId: codebase.id, path }, 'project.repair_failed');
    return `Could not repair "${name}": ${toError(error).message}`;
  }
}

/**
 * Handle /remove-project command: deletes a project and its worktrees (deleteProject),
 * refusing while something holds one of them. Only the operator or an admin may, as the
 * `projectRemove` operation declares and the operator table checks.
 */
export async function handleRemoveProject(message: string, actor: RunActor): Promise<string> {
  const { args } = parseSlashCommand(message);
  if (args.length < 1) {
    return 'Usage: /remove-project <id|name>';
  }
  try {
    if (!(await adminMay(actor, async id => (await userDb.getUserById(id))?.role)))
      return adminOnlyRefusal(operatorDeclarations.projectRemove).message;
  } catch (error) {
    if (error instanceof UserLookupFailedError) {
      getLog().error({ err: error.cause }, 'project.remove_caller_lookup_failed');
      return error.message;
    }
    throw error;
  }

  const projectName = args[0];

  const reference = resolveProjectReference(
    await codebaseDb.listCodebaseRegistrations(),
    projectName
  );
  if (reference.kind === 'not_found') return `Project "${projectName}" not found.`;
  if (reference.kind === 'ambiguous')
    return ambiguousRegistration(projectName, reference.candidates, '/remove-project <id>');
  const codebase = reference.project;

  try {
    await deleteProject({ id: codebase.id, default_cwd: codebase.stored_default_cwd });
  } catch (error) {
    const refusal = projectRemovalRefusalOf(error);
    if (refusal) return refusal.message;
    throw error;
  }
  getLog().info({ name: codebase.name, id: codebase.id }, 'project.remove_completed');
  return `Project "${codebase.name}" removed.\nPath was: ${codebase.stored_default_cwd}`;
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
 * two projects share is refused. Updates by the DB primary key
 * (conversation.id), never the platform conversation id.
 */
export async function handleSetProject(
  message: string,
  conversation: Conversation
): Promise<string> {
  const { args } = parseSlashCommand(message);
  if (args.length < 1) {
    return 'Usage: /setproject <id|name>';
  }

  const projectName = args.join(' ');
  const codebases = await codebaseDb.listCodebases();

  const reference = resolveProjectReference(codebases, projectName);
  if (reference.kind === 'not_found') {
    const available = codebases.map(c => c.name).join(', ');
    return available
      ? `Project "${projectName}" not found.\nRegistered projects: ${available}`
      : `Project "${projectName}" not found. No projects registered — to register one, ${REGISTER_PROJECT_HINT}.`;
  }
  if (reference.kind === 'ambiguous') {
    const candidates = reference.candidates.map(c => `  - ${c.id} (${c.default_cwd})`).join('\n');
    return `Project name "${projectName}" is shared by more than one project:\n${candidates}\nUse /setproject <id> to pick one.`;
  }
  const codebase = reference.project;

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
  let reply = `Project set to **${codebase.name}**\nWorking directory: ${codebase.default_cwd}`;
  if (detachedWorktree) {
    // Cleanup tools that operate on the environments table directly are the
    // remedies: this conversation no longer names the worktree.
    reply +=
      '\n\nNote: the previous worktree was detached but left in place — clean it up with `archon isolation cleanup --days <n>` once it is stale, `archon isolation cleanup --merged` once it is merged, or from the project’s Environments list in the web UI.';
  }
  return reply;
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

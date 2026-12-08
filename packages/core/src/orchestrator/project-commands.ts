/**
 * Chat project commands: /register-project, /update-project, /remove-project,
 * /setproject and /detach-project. Register and update are the chat writers of
 * `default_cwd`.
 */
import { existsSync } from 'fs';
import { isAbsolute } from 'node:path';
import { canonicalPath } from '@archon/paths/canonical-path';
import type { IPlatformAdapter, Conversation } from '../types';
import * as db from '../db/conversations';
import * as codebaseDb from '../db/codebases';
import * as sessionDb from '../db/sessions';
import * as commandHandler from '../handlers/command-handler';
import {
  ActiveContainerEnvironmentsError,
  ActiveWorktreeEnvironmentsError,
  WorktreeRegistrationChangedError,
} from '../db/codebase-delete-error';
import {
  deleteProject,
  ProjectCheckoutsHeldError,
  ProjectCloneHoldsOtherCheckoutsError,
  ProjectClonePathUnreadableError,
  ProjectWorkspaceRetainedError,
  ProjectWorktreeCleanupError,
} from '../operations/project-delete';
import { ProjectRegistrationError } from '../handlers/sql-registration';
import {
  decideLocalProject,
  ProjectKindDetectionError,
  registerLocalProject,
} from '../handlers/register-local-project';
import { toError } from '../utils/error';
import { safeDeactivateSession } from '../state/session-transitions';
import type { ProjectRegistration } from './chat-tools';
import { getLog } from './agent-log';
import { parseSlashCommand, quoteCommandArg } from '../utils/command-args';
import { resolveProjectReference } from '../services/project-reference';

function parseProjectRegistration(message: string): ProjectRegistration | null {
  const { command, args } = parseSlashCommand(message);
  if (command !== 'register-project') return null;
  const folder = args[0] === '--folder';
  const [projectName, ...pathParts] = folder ? args.slice(1) : args;
  if (!projectName || pathParts.length === 0) return null;
  return {
    projectName,
    projectPath: pathParts.join(' '),
    ...(folder ? { folder: true } : {}),
  };
}

export async function handleRegisterProject(message: string): Promise<string> {
  const registration = parseProjectRegistration(message);
  if (!registration) return 'Usage: /register-project [--folder] <name> <path>';
  try {
    return await registerProject(registration);
  } catch (error) {
    if (error instanceof ProjectKindDetectionError) return error.message;
    return `Could not register ${registration.folder ? 'folder project' : 'project'}: ${toError(error).message}`;
  }
}

export async function registerProject({
  projectName,
  projectPath,
  folder,
}: ProjectRegistration): Promise<string> {
  // Canonicalize through the one shared canonicalizer (`canonicalPath`), the same
  // one `registerFolder`, the CLI gate and `archon doctor` use. Calling a
  // different realpath variant here is what made a chat-registered project and a
  // CLI-registered project disagree on Windows and register two rows (#2927).
  // Chat input gets no shell expansion, so `~/work` arrives literally and only
  // this call can resolve it.
  const path = await canonicalPath(projectPath);

  // Check if codebase already exists with this name
  const existing = await codebaseDb.listCodebaseRegistrations();
  const alreadyExists = existing.find(c => c.name.toLowerCase() === projectName.toLowerCase());

  if (alreadyExists && !isAbsolute(alreadyExists.stored_default_cwd))
    return repairLegacyRegistration(alreadyExists.id, projectName, path, folder);

  try {
    const registered = await registerLocalProject(codebaseDb, {
      path: path,
      folder,
      name: projectName,
    });
    if (registered.status === 'not_a_repository')
      return notARepository(projectName, registered.path);
    const { result } = registered;
    const kindNote = folder ? '\nKind: folder project (runs in place)' : '';
    return `Project "${result.name}" ${result.alreadyExisted ? 'is already registered' : 'registered successfully!'}\nPath: ${result.defaultCwd}\nID: ${result.codebaseId}${kindNote}`;
  } catch (error) {
    if (error instanceof ProjectRegistrationError)
      return `Could not register ${folder ? 'folder project' : 'project'}: ${error.message}`;
    throw error;
  }
}

/**
 * Re-root a row an older version stored with a relative path. The destination
 * goes through registration's own decision, so a repair never puts a second
 * project on a checkout another project already holds.
 */
async function repairLegacyRegistration(
  id: string,
  projectName: string,
  canonicalPath: string,
  folder: boolean | undefined
): Promise<string> {
  // A repair writes the path, so it must exist.
  if (!existsSync(canonicalPath)) return `Path does not exist: ${canonicalPath}`;
  const decision = await decideLocalProject(codebaseDb, canonicalPath, { folder, mode: 'write' });
  if (decision.kind === 'not_a_repository') return notARepository(projectName, decision.path);
  if (decision.kind === 'held')
    return (
      `Project "${decision.codebase.name}" already holds ${decision.codebase.default_cwd}, so "${projectName}" was not moved there. ` +
      `Remove one of the two projects, or point "${projectName}" at a path no project holds.`
    );
  const { target } = decision;
  await codebaseDb.repairCodebaseRegistration(id, { default_cwd: target.path, kind: target.kind });
  return `Project "${projectName}" re-registered successfully!\nPath: ${target.path}\nID: ${id}`;
}

function notARepository(projectName: string, path: string): string {
  return (
    `Not a git repository: ${path}\n` +
    `To register it as a folder project, run /register-project --folder ${quoteCommandArg(projectName)} ${quoteCommandArg(path)}`
  );
}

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
  const { args } = commandHandler.parseCommand(message);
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
    return `Project "${projectName}" not found. Use /register-project to create it.`;
  if (reference.kind === 'ambiguous')
    return ambiguousRegistration(
      projectName,
      reference.candidates,
      '/update-project <id> <new-path>'
    );
  const codebase = reference.project;

  try {
    await codebaseDb.updateCodebase(codebase, { default_cwd: newPath });
  } catch (err) {
    getLog().warn({ err: err as Error, codebaseId: codebase.id, newPath }, 'project.update_failed');
    // Row gone (deleted between the fetch above and the UPDATE) is the only
    // case where "removed" is the honest answer; anything else is an
    // operational DB failure and should say so instead of blaming data state.
    if (err instanceof codebaseDb.CodebaseNotFoundError) {
      return `Project "${codebase.name}" could not be updated — it appears to have been removed. Use /register-project to re-create it.`;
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
 * Handle /remove-project command: deletes a project and its worktrees (deleteProject),
 * refusing while something holds one of them.
 */
export async function handleRemoveProject(message: string): Promise<string> {
  const { args } = commandHandler.parseCommand(message);
  if (args.length < 1) {
    return 'Usage: /remove-project <id|name>';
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
    if (
      error instanceof ProjectCheckoutsHeldError ||
      error instanceof ProjectCloneHoldsOtherCheckoutsError ||
      error instanceof ProjectClonePathUnreadableError ||
      error instanceof ActiveContainerEnvironmentsError ||
      error instanceof ActiveWorktreeEnvironmentsError ||
      error instanceof WorktreeRegistrationChangedError ||
      error instanceof ProjectWorktreeCleanupError ||
      error instanceof ProjectWorkspaceRetainedError
    )
      return error.message;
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
  const { args } = commandHandler.parseCommand(message);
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
      : `Project "${projectName}" not found. No projects registered — use /register-project.`;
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
    await safeDeactivateSession(session.id, 'setproject');
  }

  // Intentionally non-destructive: clearing isolation_env_id detaches the
  // conversation from its worktree WITHOUT destroying it — the worktree may
  // hold uncommitted work and the user may switch back (project-switch is not
  // terminal, unlike conversation-closed). The env row stays active until
  // /worktree remove or the periodic isolation cleanup reaps it; we surface
  // that to the user below instead of tearing it down.
  const detachedWorktree = conversation.isolation_env_id !== null;
  await db.updateConversation(conversation.id, {
    codebase_id: codebase.id,
    cwd: null,
    isolation_env_id: null,
  });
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
    // Don't suggest `/worktree remove` here: it reads isolation_env_id from
    // THIS conversation, which we just cleared — it would short-circuit with
    // "not using a worktree". Cleanup tools that operate on the environments
    // table directly are the working remedies.
    reply +=
      '\n\nNote: the previous worktree was detached but left in place — clean it up with `archon isolation cleanup` or from the project’s Environments list in the web UI.';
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
  const result = await db.detachConversationProject({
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
      return `Cannot detach while this conversation owns work or an environment:\n${blockers.join('\n')}\nResolve runs through manage_run, CLI or Web run controls, and clean the environment through the existing isolation controls before retrying. Nothing was cancelled or removed.`;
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

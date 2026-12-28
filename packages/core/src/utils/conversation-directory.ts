/**
 * Whether the directory a conversation works in can be used, and the reply when it cannot.
 * Plain messages and the chat commands that work in that directory all ask here.
 *
 * Both checks refuse instead of using another directory: moving the agent somewhere the user
 * did not choose would widen what it can write to. Unchecked, the missing path reaches the
 * provider, whose spawn fails with an ENOENT that names its executable and not the directory.
 */
import { existsSync } from 'fs';
import { createLogger } from '@archon/paths';
import type { WorkflowCommandSurface } from '@archon/workflows/deps';
import type { Codebase, Conversation } from '../types';
import { defaultCwdProblem, moveProjectRemedy } from './codebase-path';
import type { ReplyText } from './public-message';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('conversation-directory');
  return cachedLog;
}

/** One of the checks below; `project` is the conversation's own, or null when it has none. */
export type DirectoryCheck = (
  conversation: Conversation,
  project: Codebase | null,
  surface: WorkflowCommandSurface
) => ReplyText | null;

/** The refusal when the project's own directory cannot be used, else null. */
export const projectDirectoryRefusal: DirectoryCheck = (conversation, project, surface) => {
  if (project === null) return null;
  const switchProject = `- ${surface.projectChoice ?? '`/setproject <name>` to switch this conversation to a different project'}`;
  const logged = {
    conversationId: conversation.id,
    codebaseId: project.id,
    cwd: project.default_cwd,
  };

  // Refused even with a live `cwd` override: discovery reads the project's workflows and config
  // from the stored path and swallows the error, so the turn would silently run without them.
  const problem = defaultCwdProblem(project.default_cwd, project.name);
  if (problem) {
    getLog().warn(logged, 'orchestrator.codebase_cwd_not_absolute');
    return {
      message: `${problem.message}\n\n${switchProject}`,
      publicMessage: `${problem.publicMessage ?? problem.message}\n\n${switchProject}`,
    };
  }

  // A turn in a live `cwd` override runs there, not in the project's directory. Reading workflow
  // source from a linked worktree does need that directory; `resolveWorkflowCwd` handles it.
  const worksElsewhere = conversation.cwd !== null && existsSync(conversation.cwd);
  if (worksElsewhere || existsSync(project.default_cwd)) return null;
  getLog().warn(logged, 'orchestrator.codebase_cwd_missing');
  const gone = "This conversation's project directory no longer exists";
  const remedy =
    `The project "${project.name}" is still registered, but its folder is gone — ` +
    'deleted, moved, or on a volume that is no longer mounted.\n\n' +
    // By id: the row is already known, and a name another project shares is refused.
    `- Move it to the new location: ${moveProjectRemedy(project.id, '<new-path>')}\n` +
    switchProject;
  return {
    message: `${gone}:\n\`${project.default_cwd}\`\n\n${remedy}`,
    publicMessage: `${gone}.\n\n${remedy}`,
  };
};

/**
 * The refusal when the directory the conversation works in cannot be used, else null: its `cwd`
 * override, which outlives a worktree that was cleaned up, or else the project's directory.
 */
export const workingDirectoryRefusal: DirectoryCheck = (conversation, project, surface) => {
  if (
    conversation.codebase_id !== null &&
    conversation.cwd !== null &&
    !existsSync(conversation.cwd)
  ) {
    getLog().warn(
      {
        conversationId: conversation.id,
        cwd: conversation.cwd,
        isolationEnvId: conversation.isolation_env_id,
      },
      'orchestrator.conversation_cwd_missing'
    );
    const gone = "This conversation's working directory no longer exists";
    // `/setproject` clears the override whether or not a worktree is still attached.
    const remedy = 'Run `/setproject <name>` to rebind this conversation to a project.';
    return {
      message: `${gone}:\n\`${conversation.cwd}\`\n\n${remedy}`,
      publicMessage: `${gone}.\n\n${remedy}`,
    };
  }
  return projectDirectoryRefusal(conversation, project, surface);
};

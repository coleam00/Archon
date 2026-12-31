import { createLogger } from '@archon/paths';
import type { WorkflowSourceRoots } from './workflow-source';
import { isValidCommandName } from './command-validation';
import type { LoadCommandResult } from './schemas';
import { commandProblem, resolveCommand } from './command-resolution';

/** Lazy-initialized logger, under the executor-shared name these events have always carried. */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.executor-shared');
  return cachedLog;
}

/**
 * Load a command's prompt from its file.
 *
 * @param roots - Where the command text lives, with the settings that decide the lookup: a
 *   run's frozen capture, or live roots carrying the project's config
 * @param commandName - Name of the command (without .md extension)
 * @param verifiedFiles - The verified files of a run's capture
 * @returns On success: `{ success: true, content }`. On failure: `{ success: false, reason, message }`.
 */
export async function loadCommandPrompt(
  roots: WorkflowSourceRoots,
  commandName: string,
  verifiedFiles?: ReadonlySet<string>
): Promise<LoadCommandResult> {
  // Validate command name first
  if (!isValidCommandName(commandName)) {
    getLog().error({ commandName }, 'invalid_command_name');
    return {
      success: false,
      reason: 'invalid_name',
      message: `Invalid command name (potential path traversal): ${commandName}`,
    };
  }

  const command = await resolveCommand(roots, commandName, verifiedFiles);
  if (command.kind === 'found') {
    getLog().debug({ commandName, path: command.path }, 'command_loaded');
    return { success: true, content: command.content };
  }
  const message = commandProblem(commandName, command);
  getLog().error({ commandName, kind: command.kind }, 'command_load_failed');
  switch (command.kind) {
    case 'empty':
      return { success: false, reason: 'empty_file', message };
    case 'not_found':
      return { success: false, reason: 'not_found', message };
    case 'unreadable': {
      const code = (command.cause as NodeJS.ErrnoException | undefined)?.code;
      return {
        success: false,
        reason: code === 'EACCES' ? 'permission_denied' : 'read_error',
        cause: command.cause,
        message,
      };
    }
  }
}

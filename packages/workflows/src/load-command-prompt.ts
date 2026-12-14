import { createLogger } from '@archon/paths';
import type { WorkflowDeps } from './deps';
import {
  liveSourceRoots,
  workflowSourceConfigForRoots,
  type WorkflowSourceRoots,
} from './workflow-source';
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
 * Load command prompt from file.
 *
 * Two directories are in play and they are not interchangeable. `cwd` is the workspace
 * the run acts on: it owns config, and it is where a `commands.folder` setting is read
 * from. `sourceRoots` is where the command TEXT lives — the authoring checkout, or a
 * run's frozen capture of it. They describe the same place for an ordinary in-place run
 * and differ whenever a workflow authored in one checkout executes against another.
 * Passing `cwd` for both is what made a workflow's own commands invisible inside its
 * isolated worktree.
 *
 * @param deps - Workflow dependencies (for config loading)
 * @param cwd - Target workspace; owns config only
 * @param commandName - Name of the command (without .md extension)
 * @param configuredFolder - Optional additional folder from config to search
 * @param sourceRoots - Roots to resolve command files under; defaults to reading `cwd` live
 * @returns On success: `{ success: true, content }`. On failure: `{ success: false, reason, message }`.
 */
export async function loadCommandPrompt(
  deps: Pick<WorkflowDeps, 'loadConfig'>,
  cwd: string,
  commandName: string,
  configuredFolder?: string,
  sourceRoots?: WorkflowSourceRoots,
  verifiedFiles?: ReadonlySet<string>
): Promise<LoadCommandResult> {
  const roots = sourceRoots ?? liveSourceRoots(cwd);
  const sourceConfig = sourceRoots && workflowSourceConfigForRoots(sourceRoots);
  // Validate command name first
  if (!isValidCommandName(commandName)) {
    getLog().error({ commandName }, 'invalid_command_name');
    return {
      success: false,
      reason: 'invalid_name',
      message: `Invalid command name (potential path traversal): ${commandName}`,
    };
  }

  // Opt-out comes from the SOURCE when there is one — a capture carries the settings that
  // were in force when it was taken, so a resume cannot let the target's `defaults:`
  // decide whether the bundled scope counts. Falls back to reading `cwd` live.
  const loadDefaultCommands =
    sourceConfig?.load_default_commands ?? (await configuredLoadDefaultCommands(deps, cwd));

  // The SOURCE's command folder, when a capture supplied one. `configuredFolder` is the
  // target's, which is the right answer only for an in-place run — for a captured run it
  // would search folders the frozen source never used.
  const command = await resolveCommand(roots, commandName, {
    commandFolder: sourceConfig?.command_folder ?? configuredFolder,
    loadDefaultCommands,
    verifiedFiles,
  });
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

async function configuredLoadDefaultCommands(
  deps: Pick<WorkflowDeps, 'loadConfig'>,
  cwd: string
): Promise<boolean> {
  try {
    return (await deps.loadConfig(cwd)).defaults?.loadDefaultCommands ?? true;
  } catch (error) {
    const err = error as Error;
    getLog().warn(
      {
        err,
        cwd,
        note: 'Default commands will be loaded. Check your .archon/config.yaml if this is unexpected.',
      },
      'config_load_failed_using_defaults'
    );
    return true;
  }
}

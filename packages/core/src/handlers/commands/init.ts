import { writeFile, access, mkdir } from 'fs/promises';
import { join } from 'path';
import type { WorkflowCommandSurface } from '@archon/workflows/deps';
import type { CommandReply, Conversation } from '../../types';
import * as codebaseDb from '../../db/codebases';
import { REGISTER_PROJECT_HINT } from '../../orchestrator/project-commands';
import { workingDirectoryRefusal } from '../../utils/conversation-directory';
import { failureReply } from '../../utils/public-message';
import { getLog } from './log';

/**
 * Create the .archon structure in the effective working directory: the explicit
 * runtime override (conversation.cwd) when set, else the selected project's root.
 * Web-created project conversations have codebase_id but null cwd (issue #1993),
 * so the fallback is what makes /init work there.
 */
export async function handleInitCommand(
  conversation: Conversation,
  surface: WorkflowCommandSurface
): Promise<CommandReply> {
  const initCodebase = conversation.codebase_id
    ? await codebaseDb.getCodebase(conversation.codebase_id)
    : null;
  const refusal = workingDirectoryRefusal(conversation, initCodebase, surface);
  if (refusal) return { success: false, ...refusal };
  const initCwd = conversation.cwd ?? initCodebase?.default_cwd;
  if (!initCwd) {
    return {
      success: false,
      message: `No project selected. ${
        surface.projectChoice ??
        `Pick one with /setproject <name>; to register a new one first, ${REGISTER_PROJECT_HINT}.`
      }`,
    };
  }

  const archonDir = join(initCwd, '.archon');
  const commandsDir = join(archonDir, 'commands');
  const configPath = join(archonDir, 'config.yaml');

  try {
    // Check if .archon already exists
    try {
      await access(archonDir);
      return {
        success: false,
        message: '.archon directory already exists. Nothing to do.',
      };
    } catch {
      // Directory doesn't exist, we can create it
    }

    // Not recursive: a missing project root must fail here, never be created.
    await mkdir(archonDir);
    await mkdir(commandsDir);

    // Create default config.yaml
    const defaultConfig = `# Archon repository configuration
# See: https://github.com/coleam00/Archon

# AI assistant preference (optional - overrides global default)
# assistant: claude

# Commands configuration (optional)
# commands:
#   folder: .archon/commands
#   autoLoad: true
`;
    await writeFile(configPath, defaultConfig);

    // Create example command
    const exampleCommand = join(commandsDir, 'example.md');
    const exampleContent = `---
description: Example command
---
# Example Command

This is an example command.

Arguments:
- $ARGUMENTS - The full trigger message

Task: $ARGUMENTS
`;
    await writeFile(exampleCommand, exampleContent);

    return {
      success: true,
      message: `Created .archon structure:
  .archon/
  ├── config.yaml
  └── commands/
      └── example.md

Commands are auto-discovered from .archon/commands/ — no registration needed.`,
    };
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, command: 'init' }, 'cmd.init_failed');
    return { success: false, ...failureReply(err, 'Failed to initialize') };
  }
}

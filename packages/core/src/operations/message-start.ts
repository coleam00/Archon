import { parseSlashCommand } from '../utils/command-args';
import { requireStartActor, type RunActor } from './run-authorization';

/** The slash commands core answers itself. Any other message is an AI turn. */
const COMMANDS: ReadonlySet<string> = new Set([
  'help',
  'status',
  'reset',
  'workflow',
  'register-project',
  'update-project',
  'remove-project',
  'setproject',
  'detach-project',
  'commands',
  'init',
  'worktree',
]);

/** The command `message` holds; undefined when the message is an AI turn. */
export function commandOf(message: string): ReturnType<typeof parseSlashCommand> | undefined {
  if (!message.trim().startsWith('/')) return undefined;
  const parsed = parseSlashCommand(message);
  return COMMANDS.has(parsed.command) ? parsed : undefined;
}

/**
 * Refuse a message that starts an AI turn or a new run when its user could not be looked up.
 * Called before anything is created or prepared for the message. The other commands start
 * nothing new, and the run actions among them authorize their actor themselves.
 */
export function assertMessageMayStart(message: string, actor: RunActor): void {
  const command = commandOf(message);
  if (!command || (command.command === 'workflow' && command.args[0] === 'run')) {
    requireStartActor(actor);
  }
}

import { generateConversationId } from '../utils/conversation-id';
import { CLIAdapter } from '../adapters/cli-adapter';
import { handleMessage } from '@archon/core';
import { resolveTargetProject } from '@archon/core/operations/run-target';
import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import type { RunStarted } from '@archon/core/operations/run-start-operation';
import {
  CheckoutCodebaseAmbiguousError,
  registeredProjectForPath,
} from '@archon/core/services/codebase-checkout-resolver';
import { ProjectRegistrationError } from '@archon/core/services/registration-remote';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { runStartAnnouncement } from '@archon/core/workflows/run-start-announcement';
import { callingRunId } from '../utils/calling-node';
import { COMMAND_EXITS, OPERATION_EXITS, type CommandExit } from '../utils/exit-codes';
import { followStartedRun } from './workflow-run-follow';

/**
 * The registered project `cwd` is in, or undefined when it is in none: nothing is registered.
 * A folder that matches several projects is refused, since a chat without a project would hide
 * the ambiguity.
 */
async function projectOfFolder(host: WorkflowHost, cwd: string): Promise<string | undefined> {
  try {
    return (await registeredProjectForPath(cwd, host.records.codebases))?.id;
  } catch (error) {
    if (
      !(error instanceof CheckoutCodebaseAmbiguousError) &&
      !(error instanceof ProjectRegistrationError)
    )
      throw error;
    throw new Error(`${error.message} Or name the project with --project <id|name|key>.`, {
      cause: error,
    });
  }
}

/**
 * Answer one message, then follow every run it started to its end, as `archon workflow run`
 * does: the run executes in a detached process, so the command stays only to announce it once
 * admitted (its id and how to cancel it, as a chat thread is told), print its transcript and
 * exit with its result. The message's starts and the agent's operation tools
 * run over `operatorDeps`, the deps the CLI's own operation commands run over, on `host`.
 * Each call opens a fresh conversation, bound to the project `project` names by id, name or
 * key, else to the registered project `cwd` is in, else to none. A message here never continues
 * a paused run: those are resumed per conversation. Returns 2, with nothing sent, when
 * `project` names no one project. Returns 1 when handling the message failed (its error
 * was printed as the reply) or a start it followed got no run, otherwise the exit code of the run
 * that ended worst; 0 when nothing failed. Runs the message started are followed either way.
 */
export async function chatCommand(
  message: string,
  host: WorkflowHost,
  operatorDeps: OperatorDeps,
  cwd: string,
  project?: string
): Promise<CommandExit<'chat'>> {
  // Read before anything starts, so a malformed identity is refused with nothing to undo.
  const caller = callingRunId();
  let codebaseId: string | undefined;
  if (project === undefined) {
    codebaseId = await projectOfFolder(host, cwd);
  } else {
    const named = await resolveTargetProject(host.records.codebases, project);
    if (!named.ok) {
      console.error(`Error: ${named.refusal.message}`);
      return COMMAND_EXITS.chat.unknownProject.code;
    }
    codebaseId = named.project.codebaseId;
  }
  const adapter = new CLIAdapter();
  const conversationId = generateConversationId('cli-chat');
  const started: RunStarted[] = [];

  const outcome = await handleMessage(adapter, conversationId, message, {
    actor: { kind: 'operator' },
    operatorDeps,
    codebaseId,
    onRunStarted: start => started.push(start),
  });
  let code: CommandExit<'chat'> = outcome === 'failed' ? 1 : 0;
  for (const start of started) {
    const announce = (runId: string): Promise<void> =>
      adapter.sendMessage(conversationId, runStartAnnouncement(adapter, start.workflowName, runId));
    const followed = await followStartedRun(host, start, cwd, caller, announce);
    // The follow's 2 is a refused start; chat's own 2 says that nothing was sent.
    const ended = followed === OPERATION_EXITS.runStart.refused.code ? 1 : followed;
    if (ended > code) code = ended;
  }
  return code;
}

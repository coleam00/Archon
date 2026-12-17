import type { ChatActor } from '@archon/chat-contract';
import type { RunActor } from '@archon/core/operations/run-authorization';
import { nodeExecutionMetadataSchema } from '@archon/workflows/schemas/node-execution';

/** The run and node a CLI call made from inside a workflow node acts for. */
export interface CallingNode {
  runId: string;
  nodePath: string;
}

/**
 * The node identity the engine hands a node process, checked against `WORKFLOW_ID`.
 * Callers verify that their store knows the run; this only reads the environment.
 */
export function readCallingNode(runId: string, env: NodeJS.ProcessEnv): CallingNode {
  let supplied: unknown = null;
  try {
    supplied = JSON.parse(env.ARCHON_NODE_EXECUTION || 'null');
  } catch {
    // Reported below with the same message as a missing identity.
  }
  const parsedIdentity = nodeExecutionMetadataSchema
    .pick({ runId: true, path: true })
    .safeParse(supplied);
  if (!parsedIdentity.success)
    throw new Error('WORKFLOW_ID requires ARCHON_NODE_EXECUTION as JSON with runId and path');
  const identity = parsedIdentity.data;
  if (identity.runId !== runId) throw new Error('ARCHON_NODE_EXECUTION does not match WORKFLOW_ID');
  return { runId, nodePath: identity.path };
}

/**
 * The run whose node made this foreground start, so a start that would wait for that run, or
 * one of its ancestors, is refused (`ExecuteWorkflowOptions.callerRunId`). A detached child
 * inherits the node's environment from the shell that launched it, but it waits for its caller
 * to end, so it names none.
 */
export function foregroundCaller(
  detachedProcessOwner: boolean,
  env: NodeJS.ProcessEnv = process.env
): { callerRunId?: string } {
  if (detachedProcessOwner || !env.WORKFLOW_ID) return {};
  return { callerRunId: readCallingNode(env.WORKFLOW_ID, env).runId };
}

/**
 * Who one CLI invocation acts as: the install operator, or the chat member whose turn
 * credential it carried (`TURN_CREDENTIAL_ENV`), resolved once before any command runs.
 */
export type CliCaller = { kind: 'operator' } | { kind: 'member'; actor: ChatActor };

/** The caller of every CLI invocation that carries no turn credential. */
export const OPERATOR_CALLER: CliCaller = { kind: 'operator' };

/**
 * The CLI's actor. The operator carries the name `--as` declared for whoever is answering: a
 * claim recorded with an attention wait's answer. A call made inside a workflow node also
 * carries that run and node, read from the identity the engine put in the node's environment
 * and never from an argument. A chat member acts as the user its turn credential proved, so
 * `--as`, a claim, is not read for it.
 */
export function cliActor(
  declared: string | undefined,
  caller: CliCaller,
  env: NodeJS.ProcessEnv = process.env
): RunActor {
  if (caller.kind === 'member') return caller.actor;
  return {
    kind: 'operator',
    ...(declared === undefined ? {} : { declared }),
    ...(env.WORKFLOW_ID ? { fromRun: readCallingNode(env.WORKFLOW_ID, env) } : {}),
  };
}

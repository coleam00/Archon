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
 * The node attempt a call made from inside a workflow node comes from, or undefined for a
 * call outside a node: no `WORKFLOW_ID`, or a run-level call such as the end-of-run merge
 * read, which sets `WORKFLOW_ID` with an empty `ARCHON_NODE_EXECUTION`. An identity that
 * names another run is refused, as {@link readCallingNode} refuses it. `attemptId` is
 * absent only for an identity without an attempt, which the engine never writes.
 */
export function callingAttemptIfAny(
  env: NodeJS.ProcessEnv
): (CallingNode & { attemptId?: string }) | undefined {
  if (!env.WORKFLOW_ID || !env.ARCHON_NODE_EXECUTION) return undefined;
  const node = readCallingNode(env.WORKFLOW_ID, env);
  const attempt = nodeExecutionMetadataSchema
    .pick({ attempt: true })
    .safeParse(JSON.parse(env.ARCHON_NODE_EXECUTION));
  return attempt.success ? { ...node, attemptId: attempt.data.attempt.id } : node;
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
 * The CLI's actor: the operator, with the name `--as` declared for whoever is answering.
 * The name is a claim recorded with an attention wait's answer; a gate answer refuses it.
 * A call made inside a workflow node also carries that run and node, read from the
 * identity the engine put in the node's environment and never from an argument.
 */
export function cliActor(
  declared: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): RunActor {
  return {
    kind: 'operator',
    ...(declared === undefined ? {} : { declared }),
    ...(env.WORKFLOW_ID ? { fromRun: readCallingNode(env.WORKFLOW_ID, env) } : {}),
  };
}

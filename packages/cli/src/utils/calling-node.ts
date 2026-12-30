import type { z } from 'zod';
import { CallingRunUnknownError } from '@archon/core/operations/item-act';
import type { RunActor } from '@archon/core/operations/run-authorization';
import type { CliCaller } from './cli-caller';
import {
  nodeProcessIdentitySchema,
  type NodeProcessIdentity,
} from '@archon/workflows/schemas/node-execution';

/** The run and node a CLI call made from inside a workflow node acts for. */
export interface CallingNode {
  runId: string;
  nodePath: string;
}

const callingIdentitySchema = nodeProcessIdentitySchema.pick({
  runId: true,
  path: true,
  pack: true,
  simulation: true,
});

/** The node identity the engine hands a node process; undefined when absent or malformed. */
function parseNodeIdentity(
  env: NodeJS.ProcessEnv
): z.infer<typeof callingIdentitySchema> | undefined {
  let supplied: unknown;
  try {
    supplied = JSON.parse(env.ARCHON_NODE_EXECUTION || 'null');
  } catch {
    // Malformed reads as missing: `readNodeIdentity` reports both with one message.
    return undefined;
  }
  return callingIdentitySchema.safeParse(supplied).data;
}

/** That identity, required and checked against `WORKFLOW_ID`. */
function readNodeIdentity(
  runId: string,
  env: NodeJS.ProcessEnv
): z.infer<typeof callingIdentitySchema> {
  const identity = parseNodeIdentity(env);
  if (identity === undefined)
    throw new Error('WORKFLOW_ID requires ARCHON_NODE_EXECUTION as JSON with runId and path');
  if (identity.runId !== runId) throw new Error('ARCHON_NODE_EXECUTION does not match WORKFLOW_ID');
  return identity;
}

/**
 * The run and node this process was started for. Callers verify that their store knows the
 * run; this only reads the environment.
 */
export function readCallingNode(runId: string, env: NodeJS.ProcessEnv): CallingNode {
  return { runId, nodePath: readNodeIdentity(runId, env).path };
}

/**
 * The key of the calling node's pack. Undefined for a node outside a pack, and for a node of a
 * run an older Archon started, whose identity does not name it.
 */
export function readCallingPack(runId: string, env: NodeJS.ProcessEnv): string | undefined {
  return readNodeIdentity(runId, env).pack?.key;
}

/**
 * Set when a dry run executes the calling node: its run is in the simulation's own store. It
 * only says which store the call is for; the command checks the identity (`readCallingNode`).
 */
export function readCallingSimulation(env: NodeJS.ProcessEnv): NodeProcessIdentity['simulation'] {
  return parseNodeIdentity(env)?.simulation;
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

/**
 * `error` worded for the CLI, where the run a call comes from is read from the environment
 * (`cliActor`): core refuses a call from a run its store does not know, and only this surface
 * can say where that run id came from and how to clear it.
 */
export function explainCallingRunUnknown(error: unknown): unknown {
  if (!(error instanceof CallingRunUnknownError)) return error;
  return new Error(
    `This call comes from run ${error.runId}, named by WORKFLOW_ID and ARCHON_NODE_EXECUTION in its environment, and this install's store does not know that run. If the call is not made from a node of a run of this install, unset WORKFLOW_ID and ARCHON_NODE_EXECUTION and run it again.`,
    { cause: error }
  );
}

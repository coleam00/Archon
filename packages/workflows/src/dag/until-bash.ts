import { resolveBashPath } from '@archon/git';
import type { ExecutionContext } from '@archon/provider-contract';
import { bashInvocation } from '../bash-invocation';
import { formatSubprocessFailure } from '../executor-shared';
import { writeInvocationListings } from '../invocation-listings';
import type { LoopGroupNode, LoopNode } from '../schemas';
import type { NodeExecutionRecord } from '../schemas/node-execution';
import { hostSpawnFailure, isSubprocessTimeout, type RawSubprocessRejection } from '../subprocess';
import { currentAdoptedRunDir, substituteWorkflowVariables } from '../workflow-variables';
import { getLog } from './log';
import { nodeTemplateReferences, type TemplateSources } from './references';
import { buildNodeShellEnvironment } from '../env-delivery';
import type { RunLayersContext } from './run-context';
import { runSubprocessUntilRunStops } from './run-control';

/** What one `until_bash` check decided. A cancelled run stops the loop through its caller. */
export type UntilBashOutcome =
  | { kind: 'completed' }
  /** The check exited with a number other than 0; `rejection` holds that exit and its output. */
  | { kind: 'not_completed'; rejection: RawSubprocessRejection & { code: number } }
  | { kind: 'cancelled'; message: string };

/**
 * Decide what one `until_bash` check says, in a run and in a dry run: exit 0 completes the
 * iteration, any other exit code keeps looping. An unreachable bash binary, a killed or
 * timed-out check and a fault without an exit code (such as a substitution error) throw out
 * of the node instead of looping again.
 */
export async function settleUntilBash(
  check: {
    node: LoopNode | LoopGroupNode;
    iteration: number;
    bashPath: string;
    execContext: ExecutionContext;
  },
  /** Prepares and runs the check. */
  run: () => Promise<unknown>
): Promise<UntilBashOutcome> {
  const { node, iteration, bashPath, execContext } = check;
  try {
    await run();
    return { kind: 'completed' };
  } catch (e) {
    const err = e as RawSubprocessRejection;
    if (err.cancelled) return { kind: 'cancelled', message: err.message };
    const logPrefix = node.kind === 'loop' ? 'loop' : 'loop_group';
    const logContext = { err, nodeId: node.id, iteration };
    const label = `${node.kind === 'loop' ? 'Loop node' : 'Loop group'} '${node.id}' until_bash`;
    if (hostSpawnFailure(execContext, err) !== undefined) {
      getLog().error(logContext, `${logPrefix}.until_bash_failed`);
      throw new Error(
        `${label} failed: ` +
          `cannot execute bash at '${bashPath}' (${err.code}). Set ARCHON_BASH_PATH if Git ` +
          'Bash is installed elsewhere.'
      );
    }
    const { code } = err;
    if (typeof code !== 'number') {
      getLog().error(logContext, `${logPrefix}.until_bash_unexpected_error`);
      throw checkFailure(err, label, execContext.kind === 'host' ? bashPath : undefined);
    }
    return { kind: 'not_completed', rejection: Object.assign(err, { code }) };
  }
}

/** Run a `loop` or `loop_group` node's `until_bash` for one iteration of a run. */
export async function runUntilBash(
  ctx: RunLayersContext,
  node: LoopNode | LoopGroupNode,
  check: {
    script: string;
    iteration: number;
    /** What `$node.output` and `$LOOP_PREV` refs in the script resolve against. */
    references: TemplateSources;
    loopPrevOutput: string;
    execution: NodeExecutionRecord;
  }
): Promise<UntilBashOutcome> {
  const { workflowRun, artifactsDir, stateDir, logDir, baseBranch, config } = ctx;
  const field = node.kind === 'loop' ? 'loop.until_bash' : 'loop_group.until_bash';
  // Resolved outside the check: an invalid ARCHON_BASH_PATH is a configuration error, not
  // an unmet condition. The listings are observed after the iteration ran, so the check
  // sees the typed artifacts it recorded.
  const bashPath = resolveBashPath();
  const listings = await writeInvocationListings(ctx, node);
  const site = { node, iteration: check.iteration, bashPath, execContext: ctx.execContext };
  return settleUntilBash(site, async () => {
    const script = substituteWorkflowVariables(
      check.script,
      workflowRun.id,
      workflowRun.user_message,
      artifactsDir,
      baseBranch,
      ctx.docsDir,
      undefined,
      {
        shellSafe: true,
        stateDir,
        ...listings,
        references: nodeTemplateReferences(check.script, check.references, 'shell', {
          artifactsDir,
          requiredContext: { consumerId: node.id, field },
        }),
      }
    );
    const invocation = bashInvocation(script);
    await runSubprocessUntilRunStops(
      ctx.deps.store,
      workflowRun.id,
      node.id,
      ctx.execContext,
      bashPath,
      invocation.args,
      {
        input: invocation.input,
        cwd: ctx.cwd,
        timeout: node.timeout,
        protectedEnvKeys: config.protectedEnvKeys,
        protectedCredentialValues: config.protectedCredentialValues,
        retention: {
          logDir,
          workflowRunId: workflowRun.id,
          nodeId: `${node.id}-iteration-${String(check.iteration)}`,
          label: '<until_bash>',
        },
        env: await buildNodeShellEnvironment(
          node,
          { text: check.script, label: field, runtime: 'sh' },
          ctx,
          config.envVars,
          {
            artifactsDir,
            stateDir,
            logDir,
            workflowId: workflowRun.id,
            baseBranch,
            userMessage: workflowRun.user_message,
            loopPrevOutput: check.loopPrevOutput,
            adoptedRunDir: currentAdoptedRunDir(),
            ...listings,
            nodeExecution: check.execution,
          }
        ),
      }
    );
  });
}

/** A killed check's own message quotes Archon's bash wrapper, so name the signal and output instead. */
function checkFailure(err: RawSubprocessRejection, label: string, command?: string): Error {
  if (!err.commandFailed || isSubprocessTimeout(err)) return err;
  return new Error(formatSubprocessFailure(err, label, command).userMessage);
}

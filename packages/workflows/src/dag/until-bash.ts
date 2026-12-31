import { resolveBashPath } from '@archon/git';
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
  | { kind: 'not_completed' }
  | { kind: 'cancelled'; message: string };

/**
 * Run a `loop` or `loop_group` node's `until_bash` for one iteration: exit 0 completes it,
 * any other exit code keeps looping. An unreachable bash binary and a fault without an
 * exit code (such as a substitution error) throw out of the node instead of looping again.
 */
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
  const logPrefix = node.kind === 'loop' ? 'loop' : 'loop_group';
  // Resolved outside the try: an invalid ARCHON_BASH_PATH is a configuration error, not
  // an unmet condition. The listings are observed after the iteration ran, so the check
  // sees the typed artifacts it recorded.
  const bashPath = resolveBashPath();
  const listings = await writeInvocationListings(ctx);
  try {
    const { prompt: script } = substituteWorkflowVariables(
      check.script,
      workflowRun.id,
      workflowRun.user_message,
      artifactsDir,
      baseBranch,
      ctx.docsDir,
      ctx.issueContext,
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
            issueContext: ctx.issueContext,
            adoptedRunDir: currentAdoptedRunDir(),
            ...listings,
            nodeExecution: check.execution,
          }
        ),
      }
    );
    return { kind: 'completed' };
  } catch (e) {
    const err = e as RawSubprocessRejection;
    if (err.cancelled) return { kind: 'cancelled', message: err.message };
    const logContext = { err, nodeId: node.id, iteration: check.iteration };
    const label = `${node.kind === 'loop' ? 'Loop node' : 'Loop group'} '${node.id}' until_bash`;
    if (hostSpawnFailure(ctx.execContext, err) !== undefined) {
      getLog().error(logContext, `${logPrefix}.until_bash_failed`);
      throw new Error(
        `${label} failed: ` +
          `cannot execute bash at '${bashPath}' (${err.code}). Set ARCHON_BASH_PATH if Git ` +
          'Bash is installed elsewhere.'
      );
    }
    if (typeof err.code !== 'number') {
      getLog().error(logContext, `${logPrefix}.until_bash_unexpected_error`);
      throw checkFailure(err, label, ctx.execContext.kind === 'host' ? bashPath : undefined);
    }
    return { kind: 'not_completed' };
  }
}

/** A killed check's own message quotes Archon's bash wrapper, so name the signal and output instead. */
function checkFailure(err: RawSubprocessRejection, label: string, command?: string): Error {
  if (!err.commandFailed || isSubprocessTimeout(err)) return err;
  return new Error(formatSubprocessFailure(err, label, command).userMessage);
}

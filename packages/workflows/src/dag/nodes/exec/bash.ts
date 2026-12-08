import { bashInvocation } from '../../../bash-invocation';
import { type NodeExecutionResult } from '../../../node-record-serialization';
import { resolveBashPath } from '@archon/git';
import type { ExecNode } from '../../../schemas';
import { writeInvocationListings } from '../../../invocation-listings';
import { currentAdoptedRunDir, substituteWorkflowVariables } from '../../../workflow-variables';
import { type RunLayersContext } from '../../run-context';
import { nodeTemplateReferences, buildNodeShellEnvironment } from '../../references';
import { runAndRecordExec, startExecNode } from './exec-run';

/**
 * Execute a bash (shell script) DAG node.
 * Runs the script via `bash -c`, captures stdout as node output.
 * No AI session is created — bash nodes are free/deterministic.
 */
export async function executeBashNode(
  ctx: RunLayersContext,
  node: ExecNode
): Promise<NodeExecutionResult> {
  const { workflowRun, artifactsDir, stateDir, baseBranch, docsDir, issueContext } = ctx;
  const nodeStartTime = Date.now();
  const execution = await startExecNode(ctx, node);

  // Fresh per call: executeBashNode runs once per retry attempt, so each attempt
  // observes the artifacts and node outcomes recorded before IT. A materialization failure propagates
  // to the retry/dispatch boundary as an explicit node provisioning error.
  const listings = await writeInvocationListings(ctx);
  const { prompt: finalScript } = substituteWorkflowVariables(
    node.script,
    workflowRun.id,
    workflowRun.user_message,
    artifactsDir,
    baseBranch,
    docsDir,
    issueContext,
    undefined,
    undefined,
    undefined,
    {
      shellSafe: true,
      stateDir,
      ...listings,
      references: nodeTemplateReferences(node.script, ctx, 'shell', { artifactsDir }),
    }
  );

  // Archon-managed env only — runSubprocess adds the host env for host runs and
  // delivers ONLY this bag into the container (host process.env never crosses).
  const subprocessEnv: NodeJS.ProcessEnv = buildNodeShellEnvironment(
    node,
    ctx,
    ctx.config.envVars,
    {
      artifactsDir,
      stateDir,
      logDir: ctx.logDir,
      workflowId: workflowRun.id,
      baseBranch,
      userMessage: workflowRun.user_message,
      loopUserInput: ctx.bodyLoopUserInput ?? '',
      loopPrevOutput: '',
      rejectionReason: '',
      issueContext,
      adoptedRunDir: currentAdoptedRunDir(),
      ...listings,
      nodeExecution: execution,
    }
  );

  return runAndRecordExec(
    ctx,
    node,
    execution,
    resolveBashPath(),
    () => bashInvocation(finalScript),
    subprocessEnv,
    nodeStartTime
  );
}

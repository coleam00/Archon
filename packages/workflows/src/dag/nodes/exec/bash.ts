import { type NodeExecutionResult } from '../../../node-record-serialization';
import type { ExecNode } from '../../../schemas';
import { writeInvocationListings } from '../../../invocation-listings';
import { currentAdoptedRunDir, substituteWorkflowVariables } from '../../../workflow-variables';
import { type RunLayersContext } from '../../run-context';
import { nodeTemplateReferences } from '../../references';
import { buildNodeShellEnvironment } from '../../../env-delivery';
import type { ExecInputSource } from '../../../exec-input-validation';
import { attemptExec } from './exec-attempt';
import { recordExecEnd, runExecSite, startExecNode } from './exec-run';
import { captureExecSource } from './script-source';

/**
 * Execute a bash (shell script) DAG node.
 * Runs the script via `bash -c`, captures stdout as node output.
 * No AI session is created — bash nodes are free/deterministic.
 */
export async function executeBashNode(
  ctx: RunLayersContext,
  node: ExecNode
): Promise<NodeExecutionResult> {
  const { workflowRun, artifactsDir, stateDir, baseBranch, docsDir } = ctx;
  const nodeStartTime = Date.now();
  const execution = await startExecNode(ctx, node);

  // Fresh per call: executeBashNode runs once per retry attempt, so each attempt
  // observes the artifacts and node outcomes recorded before IT. A materialization failure propagates
  // to the retry/dispatch boundary as an explicit node provisioning error.
  const listings = await writeInvocationListings(ctx, node);
  const finalScript = substituteWorkflowVariables(
    node.script,
    workflowRun.id,
    workflowRun.user_message,
    artifactsDir,
    baseBranch,
    docsDir,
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
  const env = (body: ExecInputSource): Promise<NodeJS.ProcessEnv> =>
    buildNodeShellEnvironment(node, body, ctx, ctx.config.envVars, {
      artifactsDir,
      stateDir,
      logDir: ctx.logDir,
      workflowId: workflowRun.id,
      baseBranch,
      userMessage: workflowRun.user_message,
      loopPrevOutput: '',
      adoptedRunDir: currentAdoptedRunDir(),
      ...listings,
      nodeExecution: execution,
    });

  const site = runExecSite(ctx, node);
  const end = await attemptExec(site, node, await captureExecSource(site, node, finalScript), env);
  return recordExecEnd(ctx, node, execution, end, nodeStartTime);
}

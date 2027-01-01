import { subprocessCredentialValues } from '../../../subprocess';
import { type NodeExecutionResult } from '../../../node-record-serialization';
import { type NodeExecutionRecord } from '../../../schemas/node-execution';
import type { ExecNode } from '../../../schemas';
import type { ExecInputSource } from '../../../exec-input-validation';
import { writeInvocationListings, type InvocationListings } from '../../../invocation-listings';
import { bindTypedOutputs, runTypedOutputs } from '../../../typed-output-bindings';
import { currentAdoptedRunDir, substituteWorkflowVariables } from '../../../workflow-variables';
import { type RunLayersContext } from '../../run-context';
import { nodeTemplateReferences } from '../../references';
import { buildNodeShellEnvironment } from '../../../env-delivery';
import { SCRIPT_NODE_ENVIRONMENT } from '../../../exec-environment';
import { attemptExec, type ExecInvocation, type ExecSite } from './exec-attempt';
import { recordExecEnd, runExecSite, startExecNode } from './exec-run';
import { captureExecSource, resolveScriptInvocation } from './script-source';

/**
 * Execute a script (TypeScript via bun or Python via uv) DAG node.
 * Supports both inline code snippets and named scripts discovered from .archon/scripts/.
 * stdout is captured and trimmed as the node output; stderr's bounded tail is logged as a warning.
 */
export async function executeScriptNode(
  ctx: RunLayersContext,
  node: ExecNode,
  reserveBudget: () => Promise<void>
): Promise<NodeExecutionResult> {
  const nodeStartTime = Date.now();
  // Fresh per call: one attempt, one observation.
  const listings = await writeInvocationListings(ctx, node);
  // Read at the same moment as the listings, so both describe one view of the run.
  const bound: ExecNode = {
    ...node,
    with: await bindTypedOutputs(
      node.id,
      node.with,
      runTypedOutputs(ctx.artifactsDir, ctx.workflowRun.id)
    ),
  };
  const site = runExecSite(ctx, node);
  const source = await captureExecSource(site, node, substituteScript(ctx, node, listings));
  await reserveBudget();
  const execution = await startExecNode(ctx, node);
  const end = await attemptExec(site, node, source, body =>
    scriptEnvironment(ctx, bound, body, listings, execution)
  );
  return recordExecEnd(ctx, node, execution, end, nodeStartTime);
}

/**
 * Resolve a named script once for an agent node's tool, so each call of the tool goes
 * straight to `runExecInvocation` (exec-attempt.ts). `credentialValues` is the set those runs redact.
 * @throws Error when the script cannot be resolved; RunSourceUnreadableError as a script node does.
 */
export async function prepareToolScript(
  ctx: RunLayersContext,
  node: ExecNode,
  execution: NodeExecutionRecord
): Promise<{
  site: ExecSite;
  invocation: ExecInvocation;
  env: NodeJS.ProcessEnv;
  credentialValues: readonly string[];
}> {
  const site = runExecSite(ctx, node);
  const listings = await writeInvocationListings(ctx, node);
  const source = await captureExecSource(site, node, node.script);
  const invocation = resolveScriptInvocation(site, node, source, 'tool');
  if ('errorMsg' in invocation) throw new Error(invocation.errorMsg);
  const env = await scriptEnvironment(ctx, node, source.body, listings, execution);
  const credentialValues = subprocessCredentialValues(ctx.execContext, {
    env,
    protectedEnvKeys: ctx.config.protectedEnvKeys,
    protectedCredentialValues: ctx.config.protectedCredentialValues,
  });
  return { site, invocation, env, credentialValues };
}

/**
 * Resolve before deciding whether this is inline or filesystem-backed: substitutions
 * can turn the authored field into either form. User-controlled variables stay in
 * subprocess env instead of being spliced into TS/Python source; strict node-output
 * references keep raw substitution (#2115).
 */
function substituteScript(
  ctx: RunLayersContext,
  node: ExecNode,
  listings: InvocationListings
): string {
  const { workflowRun } = ctx;
  return substituteWorkflowVariables(
    node.script,
    workflowRun.id,
    workflowRun.user_message,
    ctx.artifactsDir,
    ctx.baseBranch,
    ctx.docsDir,
    undefined,
    {
      shellSafe: true,
      stateDir: ctx.stateDir,
      ...listings,
      references: nodeTemplateReferences(node.script, ctx, 'script'),
    }
  );
}

/**
 * Archon-managed env only — runSubprocess adds the host env for host runs and
 * delivers ONLY this bag into the container (host process.env never crosses).
 * User-controlled values ride env vars (never spliced into source) — the
 * sanctioned injection-safe channel, as bash nodes use (#2115).
 */
async function scriptEnvironment(
  ctx: RunLayersContext,
  node: ExecNode,
  body: ExecInputSource,
  listings: InvocationListings,
  execution: NodeExecutionRecord
): Promise<NodeJS.ProcessEnv> {
  const { workflowRun } = ctx;
  return {
    ...(await buildNodeShellEnvironment(node, body, ctx, ctx.config.envVars, {
      artifactsDir: ctx.artifactsDir,
      stateDir: ctx.stateDir,
      logDir: ctx.logDir,
      workflowId: workflowRun.id,
      baseBranch: ctx.baseBranch,
      userMessage: workflowRun.user_message,
      loopPrevOutput: '',
      adoptedRunDir: currentAdoptedRunDir(),
      ...listings,
      nodeExecution: execution,
    })),
    ...SCRIPT_NODE_ENVIRONMENT,
  };
}

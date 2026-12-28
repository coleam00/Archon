import { formatFailureMessage } from '../../../deps';
import { MissingCliCommandError, scriptInvocation } from '../../../script-invocation';
import { subprocessCredentialValues } from '../../../subprocess';
import { finishNodeExecution } from '../../../node-execution';
import { type NodeExecutionResult } from '../../../node-record-serialization';
import { type NodeExecutionRecord } from '../../../schemas/node-execution';
import { recordNodeState } from '../../../node-event-write';
import { readFile } from 'node:fs/promises';
import {
  discoverScriptsForCwd,
  resolveNamedScript,
  type ScriptDefinition,
} from '../../../script-discovery';
import {
  capturedSourceReadGuard,
  assertCapturedFilesPresent,
  isSourceReadFailure,
} from '../../../workflow-source';
import type { ExecNode } from '../../../schemas';
import type { ExecInputSource } from '../../../exec-input-validation';
import { writeInvocationListings, type InvocationListings } from '../../../invocation-listings';
import { bindTypedOutputs, runTypedOutputs } from '../../../typed-output-bindings';
import { currentAdoptedRunDir, substituteWorkflowVariables } from '../../../workflow-variables';
import { isInlineScript } from '../../../executor-shared';
import { safeSendMessage } from '../../../platform-messages';
import { getLog } from '../../log';
import { assertNodeSourceReadable, RunSourceUnreadableError } from '../../node-source';
import { type RunLayersContext } from '../../run-context';
import { nodeTemplateReferences } from '../../references';
import { buildNodeShellEnvironment } from '../../../env-delivery';
import { execMessageContext, runAndRecordExec, startExecNode } from './exec-run';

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
  // Namespaced persisted step_name for loop_group bodies ('' → node.id at top level, #2090).
  const stepName = ctx.stepNamePrefix + node.id;
  // Fresh per call: one attempt, one observation.
  const listings = await writeInvocationListings(ctx);
  // Read at the same moment as the listings, so both describe one view of the run.
  const bound: ExecNode = {
    ...node,
    with: await bindTypedOutputs(
      node.id,
      node.with,
      runTypedOutputs(ctx.artifactsDir, ctx.workflowRun.id)
    ),
  };
  const finalScript = substituteScript(ctx, node, listings);
  const source = await captureScriptSource(ctx, finalScript, stepName);
  await reserveBudget();
  const execution = await startExecNode(ctx, node);

  const lookup = resolveScriptInvocation(ctx, node, finalScript, source.namedScripts, 'node');
  if ('errorMsg' in lookup) return recordScriptConfigFailure(ctx, node, execution, lookup.errorMsg);
  const subprocessEnv = await scriptEnvironment(ctx, bound, source, listings, execution);
  await recheckNamedScriptSource(source, finalScript, stepName);

  return runAndRecordExec(
    ctx,
    node,
    execution,
    lookup.command,
    () => lookup,
    subprocessEnv,
    nodeStartTime
  );
}

type ScriptInvocation = ReturnType<typeof scriptInvocation>;

/**
 * Resolve a named script once for an agent node's tool, so each call of the tool goes
 * straight to `runExecInvocation` (exec-run.ts). `credentialValues` is the set those runs redact.
 * @throws Error when the script cannot be resolved; RunSourceUnreadableError as a script node does.
 */
export async function prepareToolScript(
  ctx: RunLayersContext,
  node: ExecNode,
  execution: NodeExecutionRecord
): Promise<{
  invocation: ScriptInvocation;
  env: NodeJS.ProcessEnv;
  credentialValues: readonly string[];
}> {
  const listings = await writeInvocationListings(ctx);
  const source = await captureScriptSource(ctx, node.script, execution.path);
  const invocation = resolveScriptInvocation(ctx, node, node.script, source.namedScripts, 'tool');
  if ('errorMsg' in invocation) throw new Error(invocation.errorMsg);
  const env = await scriptEnvironment(ctx, node, source, listings, execution);
  const credentialValues = subprocessCredentialValues(ctx.execContext, {
    env,
    protectedEnvKeys: ctx.config.protectedEnvKeys,
    protectedCredentialValues: ctx.config.protectedCredentialValues,
  });
  return { invocation, env, credentialValues };
}

/**
 * Discovered named scripts, the discovery error, or undefined for an inline script, and the
 * selected named script's text, which env delivery scans for literal reads.
 */
interface ScriptSource {
  verifiedScriptFiles: ReadonlySet<string> | undefined;
  namedScripts: Map<string, ScriptDefinition> | Error | undefined;
  namedBody?: ExecInputSource;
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
    ctx.issueContext,
    undefined,
    {
      shellSafe: true,
      stateDir: ctx.stateDir,
      ...listings,
      references: nodeTemplateReferences(node.script, ctx, 'script'),
    }
  ).prompt;
}

/**
 * A named source is checked outside the deterministic retry classifier, so an integrity
 * failure cannot consume retries. A discovery failure is returned, not thrown, and settles
 * the node as a config failure once its execution has started.
 */
async function captureScriptSource(
  ctx: RunLayersContext,
  finalScript: string,
  stepName: string
): Promise<ScriptSource> {
  if (isInlineScript(finalScript))
    return { verifiedScriptFiles: undefined, namedScripts: undefined };
  let namedBody: ExecInputSource | undefined;
  const verifiedScriptFiles = await assertNodeSourceReadable(ctx.workflowSourceRoots, stepName);
  const namedScripts = await discoverScriptsForCwd(
    ctx.cwd,
    ctx.workflowSourceRoots,
    new Set([finalScript]),
    capturedSourceReadGuard(verifiedScriptFiles)
  )
    .then(async scripts => {
      await assertCapturedFilesPresent(verifiedScriptFiles);
      const selected = scripts.get(finalScript);
      if (selected) {
        const text = await readFile(selected.path, 'utf8');
        namedBody = { text, label: selected.path, runtime: selected.runtime };
      }
      return scripts;
    })
    .catch(error => {
      if (isSourceReadFailure(error, verifiedScriptFiles))
        throw new RunSourceUnreadableError(stepName, error);
      return error instanceof Error ? error : new Error(String(error));
    });
  return { verifiedScriptFiles, namedScripts, namedBody };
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
  source: ScriptSource,
  listings: InvocationListings,
  execution: NodeExecutionRecord
): Promise<NodeJS.ProcessEnv> {
  const { workflowRun } = ctx;
  // A named script without a body never gets here: resolution refused the node first.
  const body = source.namedBody ?? { text: node.script, label: 'script', runtime: node.runtime };
  return {
    ...(await buildNodeShellEnvironment(node, body, ctx, ctx.config.envVars, {
      artifactsDir: ctx.artifactsDir,
      stateDir: ctx.stateDir,
      logDir: ctx.logDir,
      workflowId: workflowRun.id,
      baseBranch: ctx.baseBranch,
      userMessage: workflowRun.user_message,
      loopPrevOutput: '',
      issueContext: ctx.issueContext,
      adoptedRunDir: currentAdoptedRunDir(),
      ...listings,
      nodeExecution: execution,
    })),
    // Named Python scripts run from the frozen capture, and CPython writes bytecode
    // caches beside any module it imports. A cache landing in the capture would change
    // it under the run and fail the next integrity check with a misleading message.
    // Inline scripts have no siblings, so the flag costs them nothing.
    PYTHONDONTWRITEBYTECODE: '1',
  };
}

/**
 * Named scripts are looked up across repo and home scopes.
 * Precedence: <cwd>/.archon/scripts/ > ~/.archon/scripts/ (repo wins).
 * A script node's file must match its declared runtime. An agent tool declares none, so
 * its file's extension alone decides how it runs.
 */
function resolveScriptInvocation(
  ctx: RunLayersContext,
  node: ExecNode,
  finalScript: string,
  namedScripts: ScriptSource['namedScripts'],
  caller: 'node' | 'tool'
): ScriptInvocation | { errorMsg: string } {
  if (isInlineScript(finalScript)) {
    const runtime = node.runtime === 'bun' ? 'bun' : 'uv';
    return invoke(node, runtime, { kind: 'inline', code: finalScript }, ctx);
  }
  if (namedScripts instanceof Error) {
    const err = namedScripts;
    getLog().error({ err, nodeId: node.id, cwd: ctx.cwd }, 'script_discovery_failed');
    return {
      errorMsg: `Script node '${node.id}': failed to discover scripts — ${err.message}`,
    };
  }
  const resolved = resolveNamedScript(
    namedScripts ?? new Map(),
    finalScript,
    caller === 'node' ? node : undefined
  );
  if (!resolved.ok && resolved.reason === 'runtime_mismatch') return { errorMsg: resolved.message };
  if (!resolved.ok) {
    getLog().error({ nodeId: node.id, scriptName: finalScript }, 'script_not_found');
    return {
      errorMsg: `Script node '${node.id}': named script '${finalScript}' not found in .archon/scripts/ or ~/.archon/scripts/`,
    };
  }
  return invoke(node, resolved.script.runtime, { kind: 'file', path: resolved.script.path }, ctx);
}

/** The command for a script, or the config failure that says why it cannot start. */
function invoke(
  node: ExecNode,
  runtime: Parameters<typeof scriptInvocation>[0],
  source: Parameters<typeof scriptInvocation>[1],
  ctx: RunLayersContext
): ScriptInvocation | { errorMsg: string } {
  try {
    return scriptInvocation(runtime, source, node.deps, ctx.artifactsDir, ctx.execContext.kind);
  } catch (error) {
    if (!(error instanceof MissingCliCommandError)) throw error;
    return { errorMsg: `Script node '${node.id}': ${error.message}` };
  }
}

async function recordScriptConfigFailure(
  ctx: RunLayersContext,
  node: ExecNode,
  execution: NodeExecutionRecord,
  errorMsg: string
): Promise<NodeExecutionResult> {
  await safeSendMessage(
    ctx.platform,
    ctx.conversationId,
    formatFailureMessage(ctx.platform, errorMsg, `Script node '${node.id}' failed.`),
    execMessageContext(ctx, node)
  );
  return recordNodeState(
    { store: ctx.deps.store, logDir: ctx.logDir },
    finishNodeExecution(
      execution,
      { status: 'failed', error: errorMsg, failureKind: 'config' },
      { output: { text: '' } }
    )
  );
}

/**
 * After dispatch, a rejection may follow user side effects; source recovery must not
 * replace that outcome. Recheck while execution is still known not to have started.
 */
async function recheckNamedScriptSource(
  { verifiedScriptFiles, namedScripts }: ScriptSource,
  finalScript: string,
  stepName: string
): Promise<void> {
  const selected = namedScripts instanceof Map ? namedScripts.get(finalScript) : undefined;
  if (!selected) return;
  try {
    await Promise.all([...(verifiedScriptFiles ?? [selected.path])].map(path => readFile(path)));
  } catch (error) {
    if (isSourceReadFailure(error, verifiedScriptFiles))
      throw new RunSourceUnreadableError(stepName, error);
    throw error;
  }
}

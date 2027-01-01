import { mkdir } from 'node:fs/promises';
import { checkoutSnapshotExcludes } from '../../dag/checkout-guard';
import { inputEnvVars, type NodeInputEnvironment } from '../../dag/references';
import { settleExecNode } from '../../dag/nodes/exec/exec';
import { attemptExec, type ExecEnd, type ExecSite } from '../../dag/nodes/exec/exec-attempt';
import { captureExecSource } from '../../dag/nodes/exec/script-source';
import { skipReasonForCause } from '../../dag/trigger-rule';
import { readComposedMeta } from '../../compiled-command';
import { deliverNodeEnvironment } from '../../env-delivery';
import {
  buildExecNodeEnvironment,
  hostCliEnvironment,
  SCRIPT_NODE_ENVIRONMENT,
} from '../../exec-environment';
import type { ExecInputSource } from '../../exec-input-validation';
import type { InvocationListings } from '../../invocation-listings';
import { nodeTypeName } from '../../node-type-name';
import { isAbsentInputForward, substituteTemplate, type JsonValue } from '../../output-ref';
import type { ExecNode, NodeOutput } from '../../schemas';
import type { NodeExecutionMetadata } from '../../schemas/node-execution';
import { resolveNamedScript } from '../../script-discovery';
import { runSubprocess, subprocessCredentialValues } from '../../subprocess';
import { bindTypedOutputs } from '../../typed-output-bindings';
import { currentNodeScratchDir } from '../../workflow-variables';
import {
  DRY_RUN_ID,
  bindingShellContext,
  dryRunDocsDir,
  executesCode,
  firstOperationalFailure,
  recordFailed,
  recordSkipped,
  resolveText,
  simulatedNodePath,
  type DryRunContext,
} from '../context';
import { simulatedExecution, type SimulatedExecution } from '../execution';
import {
  withheldListingsReason,
  withheldListingToken,
  writeDryRunInvocationListings,
} from '../invocation-listings';
import {
  assertAuthoredBindings,
  assertAuthoredOutput,
  authoredOutputReferences,
} from '../output-provenance';
import type { DryRunTraceEntry } from '../schemas';

/**
 * The env a dry-run code execution runs with. Its engine-built part goes through the run's
 * own {@link deliverNodeEnvironment}, so a dry run delivers and refuses large values
 * exactly as the run does, and `archon` in it reaches this engine and home as in a run.
 */
export async function prepareCodeExecution(
  ctx: DryRunContext,
  inputs: NodeInputEnvironment,
  target: { nodeId: string; source: ExecInputSource },
  /** `loopPrevOutput: undefined` leaves the variable out: a probe whose previous output is a placeholder. */
  delivered: InvocationListings & { loopPrevOutput: string | undefined },
  execution?: NodeExecutionMetadata
): Promise<{ env: NodeJS.ProcessEnv; credentialValues: string[] }> {
  await mkdir(ctx.artifactsDir, { recursive: true });
  await mkdir(ctx.stateDir, { recursive: true });
  await ctx.store.open();
  const nodeScratchDir = currentNodeScratchDir();
  if (nodeScratchDir !== undefined) await mkdir(nodeScratchDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...ctx.envVars,
    ...SCRIPT_NODE_ENVIRONMENT,
    PWD: ctx.execWorkspace,
    OLDPWD: ctx.execWorkspace,
    ...(await deliverNodeEnvironment(
      {
        ...inputs.env,
        ...buildExecNodeEnvironment({
          artifactsDir: ctx.artifactsDir,
          stateDir: ctx.stateDir,
          logDir: ctx.logDir,
          workflowId: DRY_RUN_ID,
          baseBranch: 'dry-run-base',
          docsDir: dryRunDocsDir(ctx, 'shell'),
          userMessage: ctx.userMessage,
          loopPrevOutput: delivered.loopPrevOutput ?? '',
          typedArtifactsFile: delivered.typedArtifactsFile,
          nodeOutcomesFile: delivered.nodeOutcomesFile,
          nodeExecution:
            execution === undefined
              ? null
              : { ...execution, simulation: { storeRoot: ctx.store.root } },
          inputEnvKeys: Object.keys(inputs.env),
        }),
      },
      {
        ...target,
        names: inputs.names,
        declaration: ctx.inputs.declaration,
        scratchDir: nodeScratchDir,
      }
    )),
    ...hostCliEnvironment({ kind: 'host' }, ctx.envVars ?? {}),
  };
  if (delivered.loopPrevOutput === undefined) {
    delete env.LOOP_PREV_OUTPUT;
    const keys = JSON.parse(env.ARCHON_RUN_ENV_KEYS ?? '[]') as string[];
    env.ARCHON_RUN_ENV_KEYS = JSON.stringify(keys.filter(key => key !== 'LOOP_PREV_OUTPUT'));
    const { LOOP_PREV_OUTPUT: _absent, ...files } = JSON.parse(
      env.ARCHON_ENV_FILES ?? '{}'
    ) as Record<string, string>;
    env.ARCHON_ENV_FILES = JSON.stringify(files);
  }
  return {
    env,
    credentialValues: subprocessCredentialValues(
      { kind: 'host' },
      {
        env,
        protectedEnvKeys: ctx.protectedEnvKeys,
        protectedCredentialValues: ctx.protectedCredentialValues,
      }
    ),
  };
}

/** Where a dry run's step runs: on the host, with nothing of it retained. */
function dryRunExecSite(node: ExecNode, ctx: DryRunContext): ExecSite {
  const execContext = { kind: 'host' } as const;
  return {
    cwd: ctx.execWorkspace,
    execContext,
    workflowSourceRoots: ctx.sourceRoots,
    artifactsDir: ctx.artifactsDir,
    stepName: simulatedNodePath(node.id, ctx),
    run: { id: DRY_RUN_ID, output_root: ctx.outputRoot },
    spawn: (command, args, options) =>
      runSubprocess(execContext, command, args, {
        ...options,
        protectedEnvKeys: ctx.protectedEnvKeys,
        protectedCredentialValues: ctx.protectedCredentialValues,
        retention: { standalone: true },
      }),
  };
}

/** An attempt's end as the step's `retry:` and checkout guard read it. */
function endedOutput(end: ExecEnd): NodeOutput {
  switch (end.status) {
    case 'completed':
      return { state: 'completed', ...end.certified };
    case 'skipped':
      return { state: 'skipped', output: '', cause: end.cause };
    case 'failed':
      return {
        state: 'failed',
        output: '',
        error: end.error,
        failureKind: end.failureKind,
        ...('retryable' in end ? { retryable: end.retryable } : {}),
      };
  }
}

/**
 * Run a step's own code, settled by the run's {@link settleExecNode}. Only the surroundings are
 * the dry run's: its scratch state, its trace, and no wait between attempts.
 */
export async function executeStep(
  node: ExecNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  iteration: number | undefined,
  execution: SimulatedExecution
): Promise<void> {
  const site = dryRunExecSite(node, ctx);
  let attempts = 0;
  let resolvedText: string | undefined;
  const attempt = async (): Promise<NodeOutput> => {
    attempts += 1;
    if (attempts > 1)
      execution.record = await simulatedExecution(node, ctx, execution.record?.invocation);
    // Written per attempt, so the step's text and its environment name the same files.
    const listings = await writeDryRunInvocationListings(ctx, node.id);
    const { text, inputs } = await resolveStep(node, outputs, ctx, listings);
    resolvedText = text;
    const source = await captureExecSource(site, node, text);
    const end = await attemptExec(site, node, source, async body => {
      const target = { nodeId: node.id, source: body };
      const delivered = { ...listings, loopPrevOutput: '' };
      return (await prepareCodeExecution(ctx, inputs, target, delivered, execution.record)).env;
    });
    return endedOutput(end);
  };
  const fail = (error: string): void => {
    recordFailed(node, outputs, ctx, error, resolvedText, iteration, shownAttempts(node, attempts));
  };

  let result: NodeOutput;
  try {
    result = await settleExecNode(node, {
      guard: { cwd: ctx.execWorkspace, guardedLayerSnapshots: ctx.guardedLayerSnapshots },
      excludes: checkoutSnapshotExcludes(ctx.artifactsDir, ctx.stateDir, ctx.logDir),
      attempt,
      // No code starts once the simulation is known to have failed.
      beforeRetry: () =>
        Promise.resolve(firstOperationalFailure(ctx.trace) === undefined ? undefined : 'failed'),
      violated: ({ error }) =>
        Promise.resolve({ state: 'failed', output: '', error, failureKind: 'output_contract' }),
    });
  } catch (error) {
    // Thrown past `retry:`, as in a run: an input the step may not read, or an unreadable source.
    fail((error as Error).message);
    return;
  }
  switch (result.state) {
    case 'completed':
      recordExecuted(node, result, ctx, outputs, {
        ...(resolvedText !== undefined ? { resolvedText } : {}),
        ...(iteration ? { iteration } : {}),
        ...shownAttempts(node, attempts),
      });
      return;
    case 'skipped':
      recordSkipped(node, outputs, ctx, skipReasonForCause(result.cause), result.cause, iteration);
      return;
    case 'failed': {
      // The code may have failed on an empty listing it read through its environment, as
      // `outcomes()` does, and only the dry run knows why that is empty.
      const withheld = withheldListingsReason(ctx, node.id);
      fail(withheld === undefined ? result.error : `${result.error}\n${withheld}`);
      return;
    }
    default:
      throw new Error(`Step '${node.id}' ended its attempts as '${result.state}'`);
  }
}

/** How often a step with a `retry:` ran; one without it runs once, which needs no saying. */
function shownAttempts(node: ExecNode, attempts: number): Pick<DryRunTraceEntry, 'attempts'> {
  return node.retry !== undefined && attempts > 0 ? { attempts } : {};
}

function recordExecuted(
  node: ExecNode,
  {
    output,
    structuredOutput,
    declaredOutputPaths,
  }: Extract<NodeOutput, { state: 'completed' | 'running' }>,
  ctx: DryRunContext,
  outputs: Map<string, NodeOutput>,
  shown: Pick<DryRunTraceEntry, 'resolvedText' | 'iteration' | 'attempts'>
): void {
  outputs.set(node.id, {
    state: 'completed',
    output,
    ...(structuredOutput !== undefined ? { structuredOutput } : {}),
    ...(declaredOutputPaths !== undefined ? { declaredOutputPaths } : {}),
  });
  // The value a real run records for the node. Not `??`: a structured `null` is a value. It is
  // JSON because certification parsed it from stdout.
  const value = structuredOutput !== undefined ? (structuredOutput as JsonValue) : output;
  ctx.computed.set(node.id, value);
  ctx.trace.push({
    nodeId: node.id,
    nodeType: nodeTypeName(node),
    state: 'completed',
    reason: 'executed locally',
    output,
    ...shown,
  });
}

/**
 * The run's refusal of a named script whose file disagrees with the node's `runtime:`,
 * checked without launching anything so a stubbed node is refused as the run would be. A
 * script that is missing is no refusal here: the stub stands in for it.
 */
export async function scriptRuntimeMismatch(
  node: ExecNode,
  text: string,
  ctx: DryRunContext
): Promise<string | undefined> {
  const { namedScripts } = await captureExecSource(dryRunExecSite(node, ctx), node, text);
  if (namedScripts === undefined) return undefined;
  if (namedScripts instanceof Error) throw namedScripts;
  const resolved = resolveNamedScript(namedScripts, text, node);
  return !resolved.ok && resolved.reason === 'runtime_mismatch' ? resolved.message : undefined;
}

/**
 * A step's text and input environment. Input values (#2637) resolve for a stubbed step too,
 * exactly as the executor resolves them before execution, so a value a real run would fail on
 * (unknown producer, skipped without if_skipped) fails the simulated node with the executor's
 * own error.
 */
export async function resolveStep(
  node: ExecNode,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  /** Set when the dry run executes this step. */
  listings?: InvocationListings
): Promise<{ text: string; inputs: NodeInputEnvironment }> {
  const nodeWith = await boundWith(node, ctx);
  if (listings !== undefined) assertExecutableInputs(node, nodeWith, outputs, ctx);
  // The executor's whole input environment: the node's own bindings and its block's inputs.
  const inputs = inputEnvVars({ ...node, with: nodeWith }, bindingShellContext(ctx, outputs));
  const surface = node.runtime === 'sh' ? 'shell' : 'script';
  const executed = listings && { listings };
  const text = resolveText(node.script, ctx, outputs, surface, '', ctx.inputs, executed);
  return { text, inputs };
}

function assertExecutableInputs(
  node: ExecNode,
  nodeWith: ExecNode['with'],
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext
): void {
  const references = authoredOutputReferences(outputs, ctx.loopBodyScopes, ctx.generatedOutputs);
  substituteTemplate(node.script, [...references.current, withheldListingToken(ctx, node.id)]);
  assertAuthoredBindings(Object.values(nodeWith ?? {}), outputs, references);
  const composed = readComposedMeta(node);
  assertAuthoredBindings(
    Object.entries(composed?.inputs ?? {})
      .filter(
        ([name, value]) =>
          !Object.hasOwn(nodeWith ?? {}, name) &&
          !isAbsentInputForward(name, value, ctx.inputs, composed?.forwarded ?? [])
      )
      .map(([, value]) => value),
    outputs,
    references
  );
}

/**
 * A script node's `with:` map with its typed-outputs bindings resolved by the executor's
 * own `bindTypedOutputs`, against the outputs the simulation has produced so far.
 */
function boundWith(node: ExecNode, ctx: DryRunContext): Promise<ExecNode['with']> {
  return bindTypedOutputs(node.id, node.with, async outputType =>
    ctx.typedOutputs
      .filter(({ recorded }) => recorded.outputType === outputType)
      .map(({ recorded, output }) => {
        if (executesCode(node, ctx)) assertAuthoredOutput(output, ctx.generatedOutputs);
        return recorded;
      })
  );
}

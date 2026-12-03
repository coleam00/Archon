import { resolveBashPath } from '@archon/git';
import {
  collectCredentialValues,
  redactCredentialValues,
} from '@archon/paths/credential-redaction';
import { bashInvocation } from '../bash-invocation';
import { type LoopBodyScope } from '../dag/loop-scope';
import { inputEnvVars, type RequiredOutputRefContext } from '../dag/references';
import { readComposedMeta } from '../compiled-command';
import { executionMetadata, newNodeInvocation, startNodeExecution } from '../node-execution';
import { substituteTemplate, templateToken } from '../output-ref';
import { formatHostSpawnFailure, formatSubprocessFailure } from '../executor-shared';
import { type LoopNode, type LoopGroupNode, type NodeOutput } from '../schemas';
import {
  hostSpawnFailure,
  execOwnedProcessGroup,
  isSubprocessTimeout,
  NODE_OUTPUT_MAX_BYTES,
  redactSubprocessError,
  type RawSubprocessRejection,
} from '../subprocess';
import {
  bindingShellContext,
  firstOperationalFailure,
  resolveText,
  type DryRunContext,
} from './context';
import { writeDryRunInvocationListings } from './invocation-listings';
import { loopIterationCompletes, type SimulatedCompletion } from './loop-completion';
import { prepareCodeExecution } from './nodes/exec';
import {
  assertAuthoredBindings,
  assertAuthoredOutput,
  authoredOutputReferences,
} from './output-provenance';

export class DryRunProbeOperationalError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DryRunProbeOperationalError';
  }
}

/**
 * `stopped`: another peer failed the run while this probe was being set up, so it never
 * spawned. The caller records nothing; the run's first operational failure owns the verdict.
 */
export type ProbeCompletion = SimulatedCompletion | { kind: 'stopped' };

export async function evaluateLoopCompletion(
  node: LoopNode | LoopGroupNode,
  hydrated: NodeOutput,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  previous?: NodeOutput,
  loopBodyScopes: readonly LoopBodyScope[] = ctx.loopBodyScopes
): Promise<ProbeCompletion> {
  const control = node.kind === 'loop' ? node.loop : node.loop_group;
  const completion = loopIterationCompletes(
    control,
    hydrated,
    ctx.execCode ? 'incomplete' : 'assumed'
  );
  // Operational, like a probe that cannot run: no authored expectation may count a
  // missing verdict as the failure it exercised.
  if (
    ctx.execCode &&
    control.until_bash !== undefined &&
    ctx.generatedOutputs.has(hydrated) &&
    (completion.kind === 'field' || completion.kind === 'signal')
  )
    throw new DryRunProbeOperationalError(
      `Node '${node.id}' completion requires an authored or executed output, not a generated placeholder`
    );
  if (completion.kind !== 'incomplete' || !ctx.execCode || control.until_bash === undefined)
    return completion;
  const label = `Node '${node.id}' ${node.kind === 'loop' ? 'loop' : 'loop_group'}.until_bash`;
  const timeout = node.timeout ?? 300_000;
  let credentialValues = collectCredentialValues(
    { ...process.env, ...ctx.envVars },
    ctx.protectedEnvKeys,
    ctx.protectedCredentialValues
  );
  try {
    const inputEnv = inputEnvVars(
      node,
      { ...bindingShellContext(ctx, outputs), loopBodyScopes },
      ctx.inputs
    );
    const { listings, previousText, requiredContext, execution } = await prepareProbeData(
      node,
      hydrated,
      outputs,
      ctx,
      previous,
      loopBodyScopes,
      control.until_bash
    );
    const { env, credentialValues: preparedCredentials } = await prepareCodeExecution(
      ctx,
      inputEnv,
      execution,
      { ...listings, loopPrevOutput: previousText }
    );
    credentialValues = preparedCredentials;
    const code = resolveText(control.until_bash, ctx, outputs, 'shell', previousText, ctx.inputs, {
      listings,
      requiredContext,
      loopBodyScopes,
    });
    const command = resolveBashPath();
    const invocation = bashInvocation(code);
    // The last synchronous point before spawn: setup above awaits, and a peer may have
    // failed the run meanwhile.
    if (firstOperationalFailure(ctx.trace)) return { kind: 'stopped' };
    return await executeProbe(command, invocation, ctx, env, timeout, label, credentialValues);
  } catch (error) {
    throw new DryRunProbeOperationalError(
      `${label} failed: ${redactCredentialValues(error instanceof Error ? error.message : String(error), credentialValues)}`,
      { cause: error }
    );
  }
}

async function prepareProbeData(
  node: LoopNode | LoopGroupNode,
  hydrated: NodeOutput,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext,
  previous: NodeOutput | undefined,
  loopBodyScopes: readonly LoopBodyScope[],
  code: string
) {
  const requiredContext: RequiredOutputRefContext = {
    consumerId: node.id,
    field: node.kind === 'loop' ? 'loop.until_bash' : 'loop_group.until_bash',
  };
  const observationsAvailable = [hydrated, ...outputs.values()].every(
    output => !ctx.generatedOutputs.has(output)
  );
  assertProbeOutputs(
    node,
    code,
    outputs,
    loopBodyScopes,
    previous,
    ctx,
    requiredContext,
    observationsAvailable
  );
  // Shell and child-process environment reads are independent of template spelling, so a
  // generated previous output is absent (`undefined` omits LOOP_PREV_OUTPUT), never empty:
  // an empty value is what an authored empty stub delivers.
  const previousText =
    previous === undefined ? '' : ctx.generatedOutputs.has(previous) ? undefined : previous.output;
  const listings = observationsAvailable
    ? await writeDryRunInvocationListings(ctx, {
        nodeId: node.id,
        loopGroupPath: ctx.loopGroupPath,
      })
    : { typedArtifactsFile: '', nodeOutcomesFile: '' };
  return { listings, previousText, requiredContext, execution: probeExecution(node, ctx) };
}

/**
 * The invocation a real run would hand this probe through `ARCHON_NODE_EXECUTION`: the
 * loop node taking the probe is running, at the enclosing loop frames the simulation holds.
 */
function probeExecution(
  node: LoopNode | LoopGroupNode,
  ctx: DryRunContext
): ReturnType<typeof executionMetadata> {
  return executionMetadata(
    startNodeExecution({
      runId: 'dry-run',
      path: [...ctx.loopGroupPath.map(frame => frame.groupId), node.id].join('.'),
      node,
      invocation: newNodeInvocation(
        ctx.loopGroupPath.map(frame => ({
          groupId: frame.groupId,
          iteration: frame.iteration,
        }))
      ),
    })
  );
}

function assertProbeOutputs(
  node: LoopNode | LoopGroupNode,
  code: string,
  outputs: Map<string, NodeOutput>,
  scopes: readonly LoopBodyScope[],
  previous: NodeOutput | undefined,
  ctx: DryRunContext,
  requiredContext: RequiredOutputRefContext,
  observationsAvailable: boolean
): void {
  const references = authoredOutputReferences(
    outputs,
    scopes,
    ctx.generatedOutputs,
    requiredContext
  );
  assertAuthoredBindings(Object.values(readComposedMeta(node)?.inputs ?? {}), outputs, references);
  substituteTemplate(code, [
    ...references.current,
    templateToken(String.raw`\$(?:LOOP_PREV_OUTPUT\b|\{LOOP_PREV_OUTPUT\})`, () => {
      assertAuthoredOutput(previous, ctx.generatedOutputs);
      return '';
    }),
    templateToken(
      String.raw`\$(?:(?:TYPED_ARTIFACTS_FILE|NODE_OUTCOMES_FILE)\b|\{(?:TYPED_ARTIFACTS_FILE|NODE_OUTCOMES_FILE)\})`,
      () => {
        if (!observationsAvailable)
          throw new Error('Completion probe observations require authored or executed outputs');
        return '';
      }
    ),
  ]);
}

async function executeProbe(
  command: string,
  invocation: ReturnType<typeof bashInvocation>,
  ctx: DryRunContext,
  env: NodeJS.ProcessEnv,
  timeout: number,
  label: string,
  credentialValues: readonly string[]
): Promise<SimulatedCompletion> {
  // Re-read at the last synchronous point before spawn: a peer may have failed
  // operationally while this probe was still preparing, and no trusted command
  // runs after the run is known to have stopped.
  const stopped = firstOperationalFailure(ctx.trace);
  if (stopped !== undefined)
    throw new DryRunProbeOperationalError(
      `${label} not started: node '${stopped.nodeId}' already failed operationally`
    );
  try {
    await execOwnedProcessGroup(command, invocation.args, {
      input: invocation.input,
      cwd: ctx.execWorkspace,
      env,
      timeout,
      maxBuffer: NODE_OUTPUT_MAX_BYTES,
      // Windows has no POSIX lifeline; retain its existing whole-tree timeout mode.
      node:
        process.platform === 'win32' ? { recorder: undefined, endTreeOnTimeout: true } : undefined,
    });
    return { kind: 'bash' };
  } catch (error) {
    const failure = redactSubprocessError(error as RawSubprocessRejection, credentialValues);
    if (failure.treeSurvived) ctx.survivingProbeTree = true;
    if (isSubprocessTimeout(failure))
      throw new Error(`${label} timed out after ${String(timeout)}ms`);
    const spawnMessage = formatHostSpawnFailure(
      hostSpawnFailure({ kind: 'host' }, failure),
      'sh',
      command,
      label
    );
    if (spawnMessage !== undefined) throw new Error(spawnMessage);
    if (
      typeof failure.code === 'number' &&
      !failure.signal &&
      !failure.cancelled &&
      !failure.treeSurvived
    )
      return { kind: 'incomplete' };
    const { userMessage } = formatSubprocessFailure(failure, label);
    throw new Error(failure.signal ? `${userMessage} [signal ${failure.signal}]` : userMessage);
  }
}

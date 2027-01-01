import { resolveBashPath } from '@archon/git';
import { redactCredentialValues } from '@archon/paths/credential-redaction';
import { bashInvocation } from '../bash-invocation';
import { checkLoopCompletion } from '../dag/loop-completion';
import { type LoopBodyScope } from '../dag/loop-scope';
import { inputEnvVars, type RequiredOutputRefContext } from '../dag/references';
import { settleUntilBash } from '../dag/until-bash';
import { readComposedMeta } from '../compiled-command';
import { executionMetadata, newNodeInvocation, startNodeExecution } from '../node-execution';
import { substituteTemplate, templateToken } from '../output-ref';
import { formatSubprocessFailure } from '../executor-shared';
import { type LoopNode, type LoopGroupNode, type NodeOutput } from '../schemas';
import { configCredentialValues } from '../config-credentials';
import {
  execOwnedProcessGroup,
  NODE_OUTPUT_MAX_BYTES,
  redactSubprocessError,
  type RawSubprocessRejection,
} from '../subprocess';
import {
  DRY_RUN_ID,
  bindingShellContext,
  firstOperationalFailure,
  resolveText,
  simulatedNodePath,
  type DryRunContext,
} from './context';
import { withheldListingToken, writeDryRunInvocationListings } from './invocation-listings';
import type { SimulatedCompletion } from './loop-completion';
import type { LoopCheck } from './schemas';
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

/** One simulated round of a loop, as its completion check reads it. */
export interface SimulatedRound {
  iteration: number;
  output: NodeOutput;
  /** The round before it; absent in the first. */
  previous?: NodeOutput | undefined;
  loopBodyScopes?: readonly LoopBodyScope[];
}

/**
 * Whether the round finished its loop, decided by the run's {@link checkLoopCompletion}. Only
 * how `until_bash` runs is the dry run's own: assumed to pass, or executed on the host.
 */
export async function evaluateLoopCompletion(
  node: LoopNode | LoopGroupNode,
  round: SimulatedRound,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext
): Promise<SimulatedCompletion> {
  const control = node.kind === 'loop' ? node.loop : node.loop_group;
  const { output } = round;
  let check: LoopCheck | undefined;
  const completion = await checkLoopCompletion<never>(control, {
    payload: 'structuredOutput' in output ? output.structuredOutput : undefined,
    runUntilBash: async script => {
      if (!ctx.execCode) return true;
      check = await runProbe(node, script, round, outputs, ctx);
      return check === undefined;
    },
  });
  if (completion.kind === 'failed') return completion.failure;
  const channel = completion.checks.find(({ completed }) => completed)?.channel;
  if (channel === undefined) return { kind: 'incomplete', check };
  if (channel === 'until_bash') return { kind: ctx.execCode ? 'bash' : 'assumed' };
  // Operational, like a probe that cannot run: no authored expectation may count a
  // missing verdict as the failure it exercised.
  if (ctx.execCode && control.until_bash !== undefined && ctx.generatedOutputs.has(output))
    throw new DryRunProbeOperationalError(
      `Node '${node.id}' completion requires an authored or executed output, not a generated placeholder`
    );
  return { kind: 'field' };
}

/** Executes the check; returns how it exited when it did not complete the loop. */
async function runProbe(
  node: LoopNode | LoopGroupNode,
  script: string,
  round: SimulatedRound,
  outputs: Map<string, NodeOutput>,
  ctx: DryRunContext
): Promise<LoopCheck | undefined> {
  const { output, previous, loopBodyScopes = ctx.loopBodyScopes } = round;
  let credentialValues = configCredentialValues(ctx);
  try {
    const inputEnv = inputEnvVars(node, { ...bindingShellContext(ctx, outputs), loopBodyScopes });
    const { listings, previousText, requiredContext, execution } = await prepareProbeData(
      node,
      output,
      outputs,
      ctx,
      previous,
      loopBodyScopes,
      script
    );
    const { env, credentialValues: preparedCredentials } = await prepareCodeExecution(
      ctx,
      inputEnv,
      {
        nodeId: node.id,
        source: { text: script, label: `${node.kind}.until_bash`, runtime: 'sh' },
      },
      { ...listings, loopPrevOutput: previousText },
      execution
    );
    credentialValues = preparedCredentials;
    const code = resolveText(script, ctx, outputs, 'shell', previousText, ctx.inputs, {
      listings,
      requiredContext,
      loopBodyScopes,
    });
    const bashPath = resolveBashPath();
    const invocation = bashInvocation(code);
    const outcome = await settleUntilBash(
      { node, iteration: round.iteration, bashPath, execContext: { kind: 'host' } },
      () => spawnProbe(node, bashPath, invocation, ctx, env, credentialValues)
    );
    switch (outcome.kind) {
      case 'completed':
        return undefined;
      case 'cancelled':
        throw new Error(outcome.message);
      case 'not_completed': {
        const { rejection } = outcome;
        const label = `Node '${node.id}' ${node.kind}.until_bash`;
        return {
          exitCode: rejection.code,
          diagnostic: formatSubprocessFailure(rejection, label, bashPath).userMessage,
        };
      }
    }
  } catch (error) {
    throw new DryRunProbeOperationalError(
      redactCredentialValues(
        error instanceof Error ? error.message : String(error),
        credentialValues
      ),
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
  assertProbeOutputs(node, code, hydrated, outputs, loopBodyScopes, previous, ctx, requiredContext);
  // Shell and child-process environment reads are independent of template spelling, so a
  // generated previous output is absent (`undefined` omits LOOP_PREV_OUTPUT), never empty:
  // an empty value is what an authored empty stub delivers.
  const previousText =
    previous === undefined ? '' : ctx.generatedOutputs.has(previous) ? undefined : previous.output;
  const listings = await writeDryRunInvocationListings(ctx, node.id, hydrated);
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
      runId: DRY_RUN_ID,
      path: simulatedNodePath(node.id, ctx),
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
  hydrated: NodeOutput,
  outputs: Map<string, NodeOutput>,
  scopes: readonly LoopBodyScope[],
  previous: NodeOutput | undefined,
  ctx: DryRunContext,
  requiredContext: RequiredOutputRefContext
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
    withheldListingToken(ctx, node.id, hydrated),
  ]);
}

/** @throws the check's masked rejection, or an error without an exit code when nothing may follow it. */
async function spawnProbe(
  node: LoopNode | LoopGroupNode,
  command: string,
  invocation: ReturnType<typeof bashInvocation>,
  ctx: DryRunContext,
  env: NodeJS.ProcessEnv,
  credentialValues: readonly string[]
): Promise<void> {
  // Re-read at the last synchronous point before spawn: a peer may have failed
  // operationally while this probe was still preparing, and no trusted command
  // runs after the run is known to have stopped.
  const stopped = firstOperationalFailure(ctx.trace);
  if (stopped !== undefined)
    throw new Error(
      `until_bash not started: node '${stopped.nodeId}' already failed operationally`
    );
  try {
    await execOwnedProcessGroup(command, invocation.args, {
      input: invocation.input,
      cwd: ctx.execWorkspace,
      env,
      timeout: node.timeout,
      maxBuffer: NODE_OUTPUT_MAX_BYTES,
      // Windows has no keeper to end leftovers at exit; keep its whole-tree timeout mode.
      node:
        process.platform === 'win32' ? { recorder: undefined, endTreeOnTimeout: true } : undefined,
    });
  } catch (error) {
    const failure = redactSubprocessError(error as RawSubprocessRejection, credentialValues);
    if (!failure.treeSurvived) throw failure;
    // Whatever the check exited with, no round may start beside what it left running.
    ctx.survivingProbeTree = true;
    throw new Error(failure.message);
  }
}

import { resolveBashPath } from '@archon/git';
import { bashInvocation } from '../../../bash-invocation';
import { buildNodeShellEnvironment } from '../../../env-delivery';
import { writeInvocationListings } from '../../../invocation-listings';
import { substituteWorkflowVariables } from '../../../workflow-variables';
import { nodeTemplateReferences, type TemplateSources } from '../../references';
import { runSubprocessUntilRunStops } from '../../run-control';
import { settleUntilBash } from '../../until-bash';
import type { LoopResult, LoopRun } from './loop-state';

/**
 * Whether the loop's `until_bash` passes for one iteration; a cancelled run fails the loop.
 * `references` is what `$node.output` and `$LOOP_PREV` refs in the script resolve against.
 */
export async function loopUntilBash(
  run: LoopRun,
  iteration: number,
  check: { references: TemplateSources; loopPrevOutput: string }
): Promise<boolean | { failed: LoopResult }> {
  const { ctx, node } = run;
  const { workflowRun, artifactsDir, stateDir, logDir, baseBranch, config } = ctx;
  const source = node.loop.until_bash;
  const field = 'loop.until_bash';
  // Resolved outside the check: an invalid ARCHON_BASH_PATH is a configuration error, not
  // an unmet condition. The listings are observed after the iteration ran, so the check
  // sees the typed artifacts it recorded.
  const bashPath = resolveBashPath();
  const listings = await writeInvocationListings(ctx, node);
  const site = { node, iteration, bashPath, execContext: ctx.execContext };
  const outcome = await settleUntilBash(site, async () => {
    const script = substituteWorkflowVariables(
      source,
      workflowRun.id,
      workflowRun.user_message,
      artifactsDir,
      baseBranch,
      ctx.docsDir,
      {
        stateDir,
        ...listings,
        references: nodeTemplateReferences(source, check.references, 'shell', {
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
          nodeId: `${node.id}-iteration-${String(iteration)}`,
          label: '<until_bash>',
        },
        env: await buildNodeShellEnvironment(
          node,
          { text: source, label: field, runtime: 'sh' },
          ctx,
          config.envVars,
          {
            artifactsDir,
            stateDir,
            logDir,
            workflowId: workflowRun.id,
            baseBranch,
            docsDir: ctx.docsDir,
            userMessage: workflowRun.user_message,
            loopPrevOutput: check.loopPrevOutput,
            ...listings,
            nodeExecution: run.execution,
          }
        ),
      }
    );
  });
  if (outcome.kind !== 'cancelled') return outcome.kind === 'completed';
  return {
    failed: {
      state: 'failed',
      output: '',
      error: outcome.message,
      failureKind: 'cancelled',
      ...run.progress.usage,
      loopIterations: run.progress.lastStartedIteration,
    },
  };
}

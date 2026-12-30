import { formatDeprecationNotice } from '@archon/workflows/deprecation';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import {
  resolveTopLevelInputs,
  WorkflowMissingInputsError,
} from '@archon/workflows/utils/workflow-requirements';
import { WorkflowInputContractError } from '@archon/workflows/workflow-inputs';
import { toError } from '../../utils/error';
import { getLog } from '../agent-log';
import type { DispatchScope } from './scope';

/**
 * The contract violation the inputs this invocation supplied would meet in a fresh run of
 * `definition` (#2470, #2554), when the dispatch continues an existing run instead: a continued
 * run keeps the inputs it started with, so the violation is held back and appended only to a
 * refused resume's message, where the operator learns the fresh run they might start would
 * fail too. A fresh start is judged by `runStart`'s drain, not here.
 */
export function inputsHeldBackByResume(
  { options, userMessage }: Pick<DispatchScope, 'options' | 'userMessage'>,
  definition: ResolvedWorkflow
): Error | undefined {
  try {
    resolveTopLevelInputs(definition, options.inputs, userMessage);
    return undefined;
  } catch (err) {
    // Both are user-facing contract violations: a missing required input, and a key the
    // workflow does not declare.
    if (!(err instanceof WorkflowMissingInputsError || err instanceof WorkflowInputContractError))
      throw err;
    getLog().info(
      {
        workflowName: definition.name,
        // Names only, never values — a supplied value is user content (logging rules).
        missing: err instanceof WorkflowMissingInputsError ? err.missing : undefined,
        suppliedKeys: options.inputs ? Object.keys(options.inputs) : [],
        deferred: true,
      },
      'workflow.required_inputs_unsatisfiable'
    );
    return err;
  }
}

export async function sendRunStartNotices(
  scope: DispatchScope,
  workflow: ResolvedWorkflow
): Promise<void> {
  const { platform, conversationId, parseWarnings } = scope;
  // Keys the engine dropped from this workflow's YAML (#2213). Every chat and
  // console run funnels through here, so this is the one place that covers all
  // of them. Sent before the run starts and independently of the run's own
  // output, so it lands even when the workflow immediately backgrounds itself.
  // Best-effort: a delivery failure must not stop the run the user asked for.
  if (parseWarnings && parseWarnings.length > 0) {
    const lines = parseWarnings.map(w => `- ${w}`).join('\n');
    try {
      await platform.sendMessage(
        conversationId,
        `⚠️ \`${workflow.name}\` declares keys the engine ignores:\n${lines}`
      );
    } catch (error) {
      getLog().warn(
        { err: toError(error), conversationId, workflowName: workflow.name },
        'workflow.parse_warning_delivery_failed'
      );
    }
  }

  // Deprecated bundled default (#2781). Same reach as the parse warnings above:
  // every chat and console run funnels through here, before the run launches,
  // so the removal notice lands on each surface the run reports to. Derived from
  // the definition itself — a copied override in project/global `.archon`
  // (same filename) drops the marker and the notice with it. Best-effort.
  const deprecationNotice = formatDeprecationNotice(workflow);
  if (deprecationNotice) {
    try {
      await platform.sendMessage(conversationId, deprecationNotice);
    } catch (error) {
      getLog().warn(
        { err: toError(error), conversationId, workflowName: workflow.name },
        'workflow.deprecation_notice_delivery_failed'
      );
    }
  }
}

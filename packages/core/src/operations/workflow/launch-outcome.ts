/**
 * What became of a start the run route handed to the dispatch, before any node runs: the run
 * it created or continued, or why it created none. The route waits for it and answers with
 * it, so a caller learns from a typed response, never from chat messages, whether a run
 * started. Chat surfaces do not ask for it; for them every report is a no-op. The route's
 * dispatch answers for a turn that ends without a report.
 *
 * A run is reported where the dispatch knows its id before any node runs: the background
 * path's pre-created row, and a continued run once the engine admits its resume. The route's
 * web platform starts every fresh run in the background, so a fresh foreground start, which
 * only chat platforms take, reports nothing.
 */
import type { IPlatformAdapter } from '../../types';
import { ForgeRequirementError } from '@archon/workflows/run-forge-access';
import { WorkflowCredentialPreflightError } from '@archon/workflows/run-preflight';
import { WorkflowAdoptionError } from '../workflow-adoption';
import { WorkflowContinuationError } from '../workflow-continuation';

/**
 * Why a start created no run. Each surface projects it with one exhaustive switch, so a new
 * kind fails type-check until every surface handles it.
 *
 * `no_project`: the conversation has no project the run can use.
 * `workflow_unavailable`: the named workflow cannot be started here.
 * `missing_inputs`: a required input has no value; `inputs` names them.
 * `gate_refused`: another input or `requires:` rule of the workflow refuses the start.
 * `continuation_refused`: the run it would continue, adopt or supersede cannot be taken.
 * `resume_offered`: an earlier run of the workflow in the conversation failed; the
 *   conversation offers to resume it, abandon it or start fresh.
 * `access_refused`: the start's provider credentials or forge access cannot be used.
 * `source_unavailable`: the workflow's source could not be captured or read.
 * `start_failed`: the start failed before its run existed for another reason.
 */
export const START_REFUSAL_KINDS = [
  'no_project',
  'workflow_unavailable',
  'missing_inputs',
  'gate_refused',
  'continuation_refused',
  'resume_offered',
  'access_refused',
  'source_unavailable',
  'start_failed',
] as const;
export type StartRefusalKind = (typeof START_REFUSAL_KINDS)[number];

/**
 * `message` is the reason as the conversation shows it. A refusal for missing inputs also
 * names them, so a form can mark its fields without reading the message.
 */
export type StartRefusal =
  | { kind: Exclude<StartRefusalKind, 'missing_inputs'>; message: string }
  | { kind: 'missing_inputs'; message: string; inputs: readonly string[] };

export type LaunchOutcome =
  | { started: true; runId: string }
  | { started: false; refusal: StartRefusal };

/** Only the first outcome counts: a run that starts and then fails was still started. */
export type LaunchReporter = (outcome: LaunchOutcome) => void;

/** The kind of a start that threw before its run existed, from the error's class. */
export function startFailureKind(error: Error): Exclude<StartRefusalKind, 'missing_inputs'> {
  if (error instanceof WorkflowAdoptionError || error instanceof WorkflowContinuationError)
    return 'continuation_refused';
  if (error instanceof WorkflowCredentialPreflightError || error instanceof ForgeRequirementError)
    return 'access_refused';
  return 'start_failed';
}

type RefusalTarget = {
  platform: IPlatformAdapter;
  conversationId: string;
  options?: { reportLaunch?: LaunchReporter } | undefined;
};

/** Tell the conversation why the start created no run, and its route, when one waits. */
export async function refuseStart(
  target: RefusalTarget,
  kind: Exclude<StartRefusalKind, 'missing_inputs'>,
  message: string
): Promise<void> {
  await reportRefusal(target, { kind, message });
}

/** `refuseStart` for a refusal that carries more than its message. */
export async function reportRefusal(target: RefusalTarget, refusal: StartRefusal): Promise<void> {
  await target.platform.sendMessage(target.conversationId, refusal.message);
  target.options?.reportLaunch?.({ started: false, refusal });
}

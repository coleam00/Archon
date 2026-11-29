/**
 * Batch answer an attention class by label (`archon workflow answer --label k=v ...`) and
 * overturn a recorded answer (`archon workflow answer --overturn <ref>`).
 */
import {
  answerAttentionClass,
  AttentionBatchPartialError,
  type AttentionBatchPartialResult,
} from '@archon/core/operations/attention-batch';
import {
  overturnAttentionAnswer,
  type OverturnAttentionResult,
} from '@archon/core/operations/attention-overturn';
import { attentionQueueSource } from '@archon/core/operations/attention-queue';
import type { AttentionAnswerRequest } from '@archon/core/operations/workflow-operations';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { parseAttentionLabelPairs } from '@archon/workflows/attention-queue';
import { cliActor } from '../utils/calling-node';
import { writeJsonLine } from '../utils/stdout';
import { attentionScope } from './workflow-attention';

export const WORKFLOW_ANSWER_BATCH_USAGE =
  'Usage: archon workflow answer --label <k=v> [--label <k=v>...] [--project <id|name|key> | --all] (--choose <id>... | --recommended | --text <text>) [--as <name>] [--json]\n' +
  '       archon workflow answer --overturn <ref> [--text <reason>] [--as <name>] [--json]';

export interface WorkflowAnswerBatchRequest {
  labels: readonly string[];
  project?: string;
  all?: boolean;
  selection: { choose: readonly string[] } | { recommended: true };
  text?: string;
  as?: string;
}

export interface WorkflowAnswerOverturnRequest {
  ref: string;
  reason?: string;
  as?: string;
}

export function batchAnswerInput(
  positionals: readonly string[],
  values: Record<string, unknown>
):
  | {
      project?: string;
      all?: boolean;
      selection: { choose: readonly string[] } | { recommended: true };
      text?: string;
      as?: string;
    }
  | undefined {
  const choose = (values.choose as string[] | undefined) ?? [];
  const recommended = values.recommended === true;
  if (
    positionals[2] !== undefined ||
    values.occurrence !== undefined ||
    (recommended && choose.length > 0) ||
    (values.project !== undefined && values.all === true)
  ) {
    return undefined;
  }
  return {
    project: values.project as string | undefined,
    all: values.all as boolean | undefined,
    selection: recommended ? { recommended: true } : { choose },
    text: values.text as string | undefined,
    as: values.as as string | undefined,
  };
}

export function overturnAnswerInput(
  overturn: string,
  positionals: readonly string[],
  values: Record<string, unknown>
): WorkflowAnswerOverturnRequest | undefined {
  const choose = (values.choose as string[] | undefined) ?? [];
  const labels = (values.label as string[] | undefined) ?? [];
  if (
    positionals[2] !== undefined ||
    values.occurrence !== undefined ||
    values.ref !== undefined ||
    values.withdraw !== undefined ||
    values.recommended === true ||
    choose.length > 0 ||
    labels.length > 0
  ) {
    return undefined;
  }
  return {
    ref: overturn,
    reason: values.text as string | undefined,
    as: values.as as string | undefined,
  };
}

function printPartialBatchFailure(message: string, partial: AttentionBatchPartialResult): void {
  console.error(`Error: ${message}`);
  console.error(
    `Partial progress before failure: ${String(partial.answered.length)} answered, ${String(partial.skipped.length)} skipped, ${String(partial.refused.length)} refused.`
  );
  for (const entry of partial.answered) console.error(`  answered ${entry.ref}`);
  for (const entry of partial.skipped) console.error(`  skipped ${entry.ref} (${entry.reason})`);
  for (const entry of partial.refused) console.error(`  refused ${entry.ref}: ${entry.reason}`);
}

async function reportBatchFailure(error: unknown, json: boolean | undefined): Promise<1> {
  const message = (error as Error).message;
  if (error instanceof AttentionBatchPartialError) {
    if (json) {
      await writeJsonLine({ ok: false, error: 'error', message, partial: error.partial });
    } else {
      printPartialBatchFailure(message, error.partial);
    }
    return 1;
  }
  if (json) await writeJsonLine({ ok: false, error: 'error', message });
  else console.error(`Error: ${message}`);
  return 1;
}

export async function workflowAnswerBatchCommand(
  host: WorkflowHost,
  cwd: string,
  request: WorkflowAnswerBatchRequest,
  json: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  try {
    const labels = parseAttentionLabelPairs(request.labels);
    if (Object.keys(labels).length === 0) {
      throw new Error('Batch answer requires at least one --label k=v filter.');
    }
    const scope = await attentionScope(host, cwd, { project: request.project, all: request.all });
    const answer: AttentionAnswerRequest = {
      ...request.selection,
      ...(request.text === undefined ? {} : { text: request.text }),
    };
    const deps = {
      queue: attentionQueueSource(host.deps.store, host.records.isolation),
      operations: host.operations,
    };
    const result = await answerAttentionClass(
      deps,
      { scope, labels, answer },
      cliActor(request.as, env),
      'cli'
    );
    const ok = result.refused.length === 0;
    if (json) {
      await writeJsonLine({
        ok,
        action: 'answer_batch',
        scope,
        labels,
        ...result,
      });
    } else {
      console.log(
        `Matched ${String(result.matched)} item(s): ${String(result.answered.length)} answered, ${String(result.skipped.length)} skipped, ${String(result.refused.length)} refused.`
      );
      for (const entry of result.refused) {
        console.error(
          `  refused ${entry.ref}: ${entry.reason}${
            entry.expected !== undefined && entry.actual !== undefined
              ? ` (expected revision ${String(entry.expected)}, actual ${String(entry.actual)})`
              : ''
          }`
        );
      }
    }
    return ok ? 0 : 1;
  } catch (error) {
    return reportBatchFailure(error, json);
  }
}

function overturnErrorMessage(
  result: Exclude<OverturnAttentionResult, { kind: 'overturned' | 'unchanged' }>,
  ref: string
): string {
  if (result.kind === 'not_answered') {
    return `Item '${ref}' has not been answered (${result.state}).`;
  }
  return result.kind === 'not_found'
    ? `Item '${ref}' was not found.`
    : `Nothing you may overturn has ref '${ref}'.`;
}

async function reportFailure(
  json: boolean | undefined,
  error: string,
  message: string
): Promise<1> {
  if (json) await writeJsonLine({ ok: false, error, message });
  else console.error(`Error: ${message}`);
  return 1;
}

export async function workflowAnswerOverturnCommand(
  host: WorkflowHost,
  request: WorkflowAnswerOverturnRequest,
  json: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  try {
    const result = await overturnAttentionAnswer(
      { store: host.deps.store, operations: host.operations },
      { ref: request.ref, reason: request.reason },
      cliActor(request.as, env),
      'cli'
    );
    if (
      result.kind === 'not_found' ||
      result.kind === 'unknown' ||
      result.kind === 'not_answered'
    ) {
      return await reportFailure(json, result.kind, overturnErrorMessage(result, request.ref));
    }
    const unchanged = result.kind === 'unchanged';
    if (json) {
      await writeJsonLine({
        ok: true,
        action: 'overturn',
        ref: result.ref,
        targetRunId: result.targetRunId,
        unchanged,
        overturn: result.data,
      });
    } else {
      console.log(
        unchanged
          ? `${result.ref} was already marked overturned; nothing changed.`
          : `Recorded overturn for ${result.ref} on run ${result.targetRunId}.`
      );
    }
    return 0;
  } catch (error) {
    return await reportFailure(json, 'error', (error as Error).message);
  }
}

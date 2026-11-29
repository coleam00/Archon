/**
 * Route handlers for `archon workflow answer` (by run/occurrence, by --ref/--withdraw,
 * batch by --label, and --overturn).
 */
import { fail } from './context';
import type { WorkflowRoute } from './workflow';

export async function runWorkflowAnswer(route: WorkflowRoute): Promise<number> {
  const { positionals, values, json, effectiveCwd, commands } = route;
  if (values.revision !== undefined && values.ref === undefined) {
    return await fail(json, 'Usage: archon workflow answer --ref <ref> --revision <n>');
  }
  const overturn = values.overturn as string | undefined;
  const labels = (values.label as string[] | undefined) ?? [];
  if (overturn !== undefined) {
    const input = commands.overturnAnswerInput(overturn, positionals, values);
    return input
      ? await commands.workflowAnswerOverturnCommand(route.host, input, json)
      : await fail(json, commands.WORKFLOW_ANSWER_BATCH_USAGE);
  }
  if (values.ref !== undefined || values.withdraw !== undefined) {
    return await runWorkflowAnswerByRef(route);
  }
  if (labels.length > 0) {
    const input = commands.batchAnswerInput(positionals, values);
    return input
      ? await commands.workflowAnswerBatchCommand(
          route.host,
          effectiveCwd,
          { labels, ...input },
          json
        )
      : await fail(json, commands.WORKFLOW_ANSWER_BATCH_USAGE);
  }
  const answerRunId = positionals[2];
  const answerOccurrence = values.occurrence as string | undefined;
  const choose = (values.choose as string[] | undefined) ?? [];
  const recommended = values.recommended === true;
  if (
    !answerRunId ||
    answerOccurrence === undefined ||
    positionals[3] !== undefined ||
    (recommended && choose.length > 0)
  ) {
    return await fail(
      json,
      'Usage: archon workflow answer <run-id> --occurrence <id> [--choose <id>... | --recommended] [--text <text>] [--as <name>] [--json]'
    );
  }
  return await commands.workflowAnswerCommand(
    route.host,
    answerRunId,
    answerOccurrence,
    recommended ? { recommended: true } : { choose },
    values.text as string | undefined,
    json,
    effectiveCwd,
    values.as as string | undefined
  );
}

/** `workflow answer --ref <ref>` or `--withdraw <ref>`: an item named by its queue ref. */
type ParsedRevision = number | undefined | 'invalid';

function parseRevision(raw: string | undefined): ParsedRevision {
  if (raw === undefined) return undefined;
  if (!/^\d+$/u.test(raw)) return 'invalid';
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : 'invalid';
}

async function runWorkflowAnswerByRef(route: WorkflowRoute): Promise<number> {
  const { positionals, values, json, commands } = route;
  const ref = values.ref as string | undefined;
  const withdraw = values.withdraw as string | undefined;
  const choose = (values.choose as string[] | undefined) ?? [];
  const recommended = values.recommended === true;
  const text = values.text as string | undefined;
  const as = values.as as string | undefined;
  const revision = parseRevision(values.revision as string | undefined);
  const extra = positionals[2] !== undefined || values.occurrence !== undefined;
  if (
    withdraw !== undefined &&
    ref === undefined &&
    choose.length === 0 &&
    !recommended &&
    !extra &&
    revision === undefined
  ) {
    if (text !== undefined) return await fail(json, commands.WORKFLOW_ANSWER_REF_USAGE);
    return await commands.workflowAnswerRefCommand(route.host, { withdraw, as }, json);
  }
  const request =
    ref !== undefined &&
    withdraw === undefined &&
    !extra &&
    revision !== 'invalid' &&
    !(recommended && choose.length > 0)
      ? {
          ref,
          selection: recommended ? { recommended: true as const } : { choose },
          ...(revision === undefined ? {} : { expectedRevision: revision }),
          text,
          as,
        }
      : undefined;
  if (request === undefined) return await fail(json, commands.WORKFLOW_ANSWER_REF_USAGE);
  return await commands.workflowAnswerRefCommand(route.host, request, json);
}

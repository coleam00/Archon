/**
 * How a check of workflows reads as CLI text: the plain `validate workflows` command's report,
 * and the `workflowValidate` operation's (`--project`). It loads no part of the check itself.
 */
import type { workflowValidateOperationEntries } from '@archon/core/operations/workflow-validate-operation';
import type {
  ValidationIssue,
  WorkflowCheckReport,
  WorkflowValidationResult,
} from '@archon/workflows/schemas/validation-result';
import { OPERATION_EXITS } from '../utils/exit-codes';
import type { OperationText } from './operator-operations';

export function formatIssue(issue: ValidationIssue, indent = '    '): string {
  const prefix = issue.level.toUpperCase();
  const nodeStr = issue.nodeId ? ` Node '${issue.nodeId}':` : '';
  let line = `${indent}${prefix} [${issue.field}]${nodeStr} ${issue.message}`;
  if (issue.hint) {
    line += `\n${indent}  ${issue.hint}`;
  }
  return line;
}

export function formatValidationResult(displayName: string, issues: ValidationIssue[]): string {
  const hasErrors = issues.some(i => i.level === 'error');
  const hasWarnings = issues.some(i => i.level === 'warning');
  const statusLabel = hasErrors ? 'ERRORS' : hasWarnings ? 'WARNINGS' : 'ok';

  let output = `  ${displayName.padEnd(40, ' ')} ${statusLabel}`;
  for (const issue of issues) {
    output += '\n' + formatIssue(issue);
  }
  return output;
}

/** A load error is shown with its file, so the reader knows which file to fix. */
function formatWorkflowResult(result: WorkflowValidationResult): string {
  const displayName = result.filename
    ? `${result.workflowName} (${result.filename})`
    : result.workflowName;
  return formatValidationResult(displayName, result.issues);
}

/** A name that matches no workflow, with the names that do. */
export function unknownWorkflowText({
  message,
  suggestions,
  available,
}: {
  message: string;
  suggestions: readonly string[];
  available: readonly string[];
}): string {
  return [
    message,
    ...(suggestions.length > 0
      ? [`Did you mean: ${suggestions.map(s => `'${s}'`).join(', ')}?`]
      : []),
    `Available workflows: ${available.join(', ')}`,
  ].join('\n');
}

/** How many definition files are uncommitted, as every command that reads them says it. */
export function uncommittedFilesText(files: readonly unknown[]): string {
  return `${String(files.length)} uncommitted definition file${files.length === 1 ? '' : 's'}`;
}

/** Which files were checked, when they are in git: the commit, and the uncommitted files on it. */
function checkedLines({ commit, uncommitted, problem }: WorkflowCheckReport['checked']): string[] {
  if (commit === null) return problem === undefined ? [] : [`Checked: ${problem}`];
  const files =
    uncommitted === null
      ? (problem ?? 'its uncommitted files could not be read')
      : uncommittedFilesText(uncommitted);
  return [`Checked: commit ${commit.slice(0, 12)}, ${files}`];
}

/** A check's report as text. `uncheckedHint` says how to check the workflows it left out. */
export function workflowReportText(
  title: string,
  { checked, results, summary }: WorkflowCheckReport,
  uncheckedHint: string
): string {
  const { valid, errors, warnings, unchecked } = summary;
  return [
    `\n${title}`,
    ...checkedLines(checked),
    '',
    ...results.map(formatWorkflowResult),
    `\nResults: ${valid} valid, ${errors} with errors${warnings > 0 ? `, ${warnings} with warnings` : ''}`,
    ...(unchecked > 0
      ? [
          `Not checked: ${unchecked} bundled or installed workflow${unchecked === 1 ? '' : 's'}. ${uncheckedHint}`,
        ]
      : []),
  ].join('\n');
}

type WorkflowValidateEntries = typeof workflowValidateOperationEntries;

/** The text of the check as an operation. */
export const WORKFLOW_VALIDATE_TEXT: {
  [Name in keyof WorkflowValidateEntries]: OperationText<WorkflowValidateEntries[Name], Name>;
} = {
  workflowValidate: {
    text: async report =>
      workflowReportText(
        `Validating workflows in ${report.checked.checkout}`,
        report,
        'Name one to check it.'
      ),
    refusal: refusal =>
      refusal.code === 'unknown_workflow'
        ? unknownWorkflowText(refusal)
        : `Error: ${refusal.message}`,
    exitCode: ({ summary }) =>
      summary.errors > 0 ? OPERATION_EXITS.workflowValidate.errors.code : 0,
  },
};

/**
 * The `display` issues `archon validate` adds to each workflow's result: what a workflow's own
 * display declarations get wrong, and, from `validate.ts`, what a pack's stages leave a reader
 * without (`packDisplayIssues`).
 */
import { displayDeclarationFindings } from '@archon/workflows/display-declarations';
import type { WorkflowWithSource } from '@archon/workflows/schemas/workflow';
import { makeWorkflowResult } from '@archon/workflows/validator';
import type { ValidationIssue, WorkflowValidationResult } from '@archon/workflows/validator';

/**
 * Each workflow's display declarations a reader counts with and cannot read, as errors by the
 * workflow's name: a mark's unknown `means`, a `results` pointer its result does not declare
 * (`display-declarations.ts`). Checked on the flattened workflow discovery returns.
 */
export function displayDeclarationIssues(
  entries: readonly WorkflowWithSource[]
): Map<string, ValidationIssue[]> {
  const byWorkflow = new Map<string, ValidationIssue[]>();
  for (const { workflow } of entries) {
    const issues = displayDeclarationFindings(workflow).map(
      ({ message, hint }): ValidationIssue => ({ level: 'error', field: 'display', message, hint })
    );
    if (issues.length > 0) byWorkflow.set(workflow.name, issues);
  }
  return byWorkflow;
}

/**
 * `results` with each stage's display issues added to its workflow's own result, so a stage
 * reads as one entry. A stage with no result is one this call does not report.
 */
export function withDisplayIssues(
  results: WorkflowValidationResult[],
  byStage: ReadonlyMap<string, ValidationIssue[]>
): WorkflowValidationResult[] {
  return results.map(result => {
    const issues = byStage.get(result.workflowName);
    return issues === undefined
      ? result
      : makeWorkflowResult(result.workflowName, [...result.issues, ...issues], result.filename);
  });
}

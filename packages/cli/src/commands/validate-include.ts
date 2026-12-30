import type { WorkflowWithSource } from '@archon/workflows/schemas/workflow';
import type { ValidationIssue } from '@archon/workflows/validator';

/**
 * One line per included workflow whose run-owned fields this workflow drops and does not set.
 * Not a warning: what applies instead is often right, and a workflow cannot state that it
 * wants no `resource` or `budget`, so a warning could never be settled.
 */
export function includeIssues({
  workflow,
  droppedByIncludes = [],
}: WorkflowWithSource): ValidationIssue[] {
  return droppedByIncludes.map(({ block, fields }) => ({
    level: 'info',
    field: 'include',
    message: `includes '${block}' and ignores its ${fields.map(({ field }) => field).join(', ')}, which only the workflow being run can set. In a run of '${workflow.name}', ${fields.map(({ field, unset }) => `${field} ${unset}`).join('; ')}`,
    hint: `Nothing to do if that is right for '${workflow.name}'. If its runs need something else, set that on '${workflow.name}'.`,
  }));
}

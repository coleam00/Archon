/** What checking a project's workflows finds: the shape the CLI prints and the operation returns. */
import { z } from 'zod';
import { definitionFilesSchema } from './run-definitions';

/** One problem, with where it is and how to fix it. */
export const validationIssueSchema = z.object({
  /** `info` tells the author a fact that may need no action; it is not counted as a warning. */
  level: z.enum(['error', 'warning', 'info']),
  code: z.literal('shell_output_ref').optional(),
  nodeId: z.string().optional(),
  field: z.string(),
  message: z.string(),
  hint: z.string().optional(),
  suggestions: z.array(z.string()).optional(),
});
export type ValidationIssue = z.infer<typeof validationIssueSchema>;

/** One workflow's problems (Level 3), or those of a pack file named as the workflow. */
export const workflowValidationResultSchema = z.object({
  workflowName: z.string(),
  filename: z.string().optional(),
  valid: z.boolean(),
  issues: z.array(validationIssueSchema),
});
export type WorkflowValidationResult = z.infer<typeof workflowValidationResultSchema>;

/**
 * Which version of a project's files a check read: the checkout as it is now, said as the commit
 * it is on and the definition files uncommitted there. Workflows of the Archon home, and bundled
 * and installed ones, are not part of that commit.
 */
export const checkedVersionSchema = z.object({
  checkout: z.string(),
  /** Null outside git, and before the first commit. */
  commit: z.string().nullable(),
  /**
   * The uncommitted files at the paths a run reads its definitions from: workflows, commands,
   * scripts, pack settings and the project config. Null when there is no commit to compare with,
   * or when they could not be compared; `problem` then says why.
   */
  uncommitted: definitionFilesSchema.nullable(),
  problem: z.string().optional(),
});
export type CheckedVersion = z.infer<typeof checkedVersionSchema>;

/** What one check of a project's workflows found. */
export const workflowCheckReportSchema = z.object({
  checked: checkedVersionSchema,
  /** Each workflow reported, and each pack file with a problem; the most errors come first. */
  results: z.array(workflowValidationResultSchema),
  summary: z.object({
    total: z.number().int(),
    valid: z.number().int(),
    /** How many results have an error. */
    errors: z.number().int(),
    /** How many results have a warning. */
    warnings: z.number().int(),
    /** Bundled and installed workflows a check that names none leaves out. */
    unchecked: z.number().int(),
  }),
});
export type WorkflowCheckReport = z.infer<typeof workflowCheckReportSchema>;

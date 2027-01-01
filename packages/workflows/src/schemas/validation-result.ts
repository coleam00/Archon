/** What checking a project's workflows finds: the shape the CLI prints and the operation returns. */
import { z } from 'zod';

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

/** What one check of a project's workflows found. */
export const workflowCheckReportSchema = z.object({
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

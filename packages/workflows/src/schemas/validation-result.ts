/**
 * What checking a project's workflows finds, and what listing them read: the shapes the CLI
 * prints and the API returns.
 */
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

/**
 * Which version of a project's files a list of its workflows read: what a start reads, with the
 * base branch as last fetched. `checkedVersionSchema` is the other reading, a checkout as it is.
 */
export const listedDefinitionsSchema = z.object({
  /** The project's registered checkout, whose uncommitted files a start lays on the base. */
  checkout: z.string(),
  /** The base branch, such as `origin/dev`. Null when it cannot be told; `problem` says why. */
  base: z.string().nullable(),
  /** Null when the repository has no remote: the base is then a local branch, never fetched. */
  remote: z.string().nullable(),
  /** The base's commit. Null, as `uncommitted` is, when a start cannot read its files. */
  commit: z.string().nullable(),
  /** The uncommitted files of `checkout` that a start lays on the base. */
  uncommitted: definitionFilesSchema.nullable(),
  /** When the base was last fetched into this repository. Null when that is not known. */
  fetchedAt: z.iso.datetime().nullable(),
  /** Why a start cannot read the project's files, with the fix. */
  problem: z.string().optional(),
});
export type ListedDefinitions = z.infer<typeof listedDefinitionsSchema>;

/** A workflow a list found that a start of the project does not run, and why. */
export const notStartableWorkflowSchema = z.object({
  name: z.string(),
  /** `branch_only`: a file of the project that no start sees. `refused`: a start reads the name and refuses it. */
  reason: z.enum(['branch_only', 'refused']),
  message: z.string(),
});
export type NotStartableWorkflow = z.infer<typeof notStartableWorkflowSchema>;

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

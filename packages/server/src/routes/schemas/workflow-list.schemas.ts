/**
 * Zod schemas for the GET /api/workflows response: the workflow list, whose nodes carry
 * their closed kind.
 */
import { z } from '@hono/zod-openapi';
import {
  listedDefinitionsSchema,
  notStartableWorkflowSchema,
} from '@archon/workflows/schemas/validation-result';
import { workflowNodeKindSchema } from '@archon/workflows/node-type-name';
import { workflowDefinitionObjectSchema } from '@archon/workflows/schemas/workflow';
import { workflowLoadErrorSchema, workflowSourceSchema } from './workflow.schemas';

/**
 * A node in the list response, as the route serializes it: the engine's normalized node with
 * its closed kind (`nodeTypeName`) under `kind`, the same value the pack graph serves, in
 * place of the engine's discriminator. A loop group's body nodes are list nodes too. Only the
 * fields every node carries are declared; the rest of the engine node passes through as it is.
 * Not the authored `DagNode`: the route sends normalized nodes (a shell step is
 * `{ script, runtime: 'sh' }`, not `{ bash }`), which the authored schema rejects.
 */
const workflowListNodeSchema = z
  .looseObject({
    id: z.string(),
    kind: workflowNodeKindSchema,
    depends_on: z.array(z.string()).optional(),
    get loop_group() {
      return z.looseObject({ nodes: z.array(workflowListNodeSchema) }).optional();
    },
  })
  .meta({ id: 'WorkflowListNode' });

/** A workflow entry in the list response, including its source. */
export const workflowListEntrySchema = z
  .object({
    workflow: workflowDefinitionObjectSchema
      .extend({ nodes: z.array(workflowListNodeSchema) })
      .meta({ id: 'WorkflowListDefinition' }),
    source: workflowSourceSchema,
    /** Runs only when another workflow includes it; every start of its own is refused. */
    includeOnly: z.boolean(),
    /**
     * Non-fatal warnings raised while parsing this workflow's YAML — today, keys
     * the engine silently drops (#2213). The workflow still loads and runs;
     * these tell the author what was ignored. Omitted when there are none.
     */
    parseWarnings: z.array(z.string()).optional(),
  })
  .openapi('WorkflowListEntry');

/** GET /api/workflows response. */
export const workflowListResponseSchema = z
  .object({
    workflows: z.array(workflowListEntrySchema),
    /**
     * Repo-owner-curated workflow names from `.archon/config.yaml`
     * `recommendedWorkflows`, filtered to names present in `workflows` and
     * preserved in declared order. Empty when no project context or no key.
     */
    recommended: z.array(z.string()),
    errors: z.array(workflowLoadErrorSchema).optional(),
    /** The workflows found in the project that a start of it does not run, each with why. */
    notStartable: z.array(notStartableWorkflowSchema),
    /** Which files the list read. Absent for a folder project, which is read as it is. */
    definitions: listedDefinitionsSchema.optional(),
  })
  .openapi('WorkflowListResponse');

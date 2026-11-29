/**
 * Request/response Zod schemas for batch attention answering and overturn tracking (#6028).
 */
import { z } from '@hono/zod-openapi';
import type {
  AttentionBatchResult,
  BatchAnsweredEntry,
  BatchRefusedEntry,
  BatchSkippedEntry,
} from '@archon/core/operations/attention-batch';
import { attentionLabelKeySchema, attentionLabelsSchema } from '@archon/workflows/schemas/dag-node';
import {
  attentionAnswererSchema,
  declaredAnswererNameSchema,
} from '@archon/workflows/schemas/workflow-run';

/** POST /api/attention/answer-batch body: answer all open queue items matching exact labels. */
export const answerAttentionBatchBodySchema = z
  .object({
    project: z.string().min(1).optional(),
    all: z.boolean().optional(),
    labels: attentionLabelsSchema.refine(value => Object.keys(value).length > 0, {
      message: 'At least one label is required',
    }),
    choose: z.array(z.string().min(1)).optional(),
    recommended: z.literal(true).optional(),
    text: z.string().optional(),
    revisions: z.record(z.string(), z.number().int().positive()).optional(),
    as: declaredAnswererNameSchema.optional(),
  })
  .refine(body => !(body.recommended === true && (body.choose?.length ?? 0) > 0), {
    message: 'Use choose or recommended, not both',
  })
  .openapi('AnswerAttentionBatchBody');

const batchAnsweredEntrySchema = z.object({
  ref: z.string(),
  kind: z.enum(['ask_answered', 'answered']),
  runId: z.string().optional(),
  settled: z.boolean().optional(),
  nothingStarted: z.literal(true).optional(),
  cancelled: z.boolean().optional(),
  continues: z.boolean().optional(),
});

const batchRefusedEntrySchema = z.object({
  ref: z.string(),
  reason: z.string(),
  expected: z.number().int().optional(),
  actual: z.number().int().optional(),
});

const batchSkippedEntrySchema = z.object({
  ref: z.string(),
  reason: z.enum(['unchanged', 'none', 'moved']),
});

/** POST /api/attention/answer-batch response. */
export const answerAttentionBatchResponseSchema = z
  .object({
    matched: z.number().int().nonnegative(),
    answered: z.array(batchAnsweredEntrySchema),
    refused: z.array(batchRefusedEntrySchema),
    skipped: z.array(batchSkippedEntrySchema),
  })
  .openapi('AnswerAttentionBatchResponse');

/** POST /api/attention/answer-batch 500 partial-failure response when earlier items committed. */
export const answerAttentionBatchPartialErrorSchema = z
  .object({
    error: z.string(),
    partial: z.object({
      answered: z.array(batchAnsweredEntrySchema),
      refused: z.array(batchRefusedEntrySchema),
      skipped: z.array(batchSkippedEntrySchema),
    }),
  })
  .openapi('AnswerAttentionBatchPartialError');

// Compile-time bidirectional conformance check against @archon/core's AttentionBatchResult owner.
type ExactMatch<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _assertBatchAnsweredMatchesCore: ExactMatch<
  z.infer<typeof batchAnsweredEntrySchema>,
  BatchAnsweredEntry
> = true;
const _assertBatchRefusedMatchesCore: ExactMatch<
  z.infer<typeof batchRefusedEntrySchema>,
  BatchRefusedEntry
> = true;
const _assertBatchSkippedMatchesCore: ExactMatch<
  z.infer<typeof batchSkippedEntrySchema>,
  BatchSkippedEntry
> = true;
const _assertBatchResultMatchesCore: ExactMatch<
  z.infer<typeof answerAttentionBatchResponseSchema>,
  AttentionBatchResult
> = true;
void _assertBatchAnsweredMatchesCore;
void _assertBatchRefusedMatchesCore;
void _assertBatchSkippedMatchesCore;
void _assertBatchResultMatchesCore;

/** POST /api/attention/overturn body: mark a previously answered ask or wait as overturned. */
export const overturnAttentionItemBodySchema = z
  .object({
    ref: z.string().min(1),
    reason: z.string().optional(),
    as: declaredAnswererNameSchema.optional(),
  })
  .openapi('OverturnAttentionItemBody');

/** POST /api/attention/overturn response. */
export const overturnAttentionItemResponseSchema = z
  .object({
    ref: z.string(),
    targetRunId: z.string(),
    unchanged: z.boolean(),
    originalAnswerer: attentionAnswererSchema.nullable(),
    labels: z.record(z.string(), z.string()),
    overturnedBy: attentionAnswererSchema.nullable(),
    reason: z.string().optional(),
  })
  .openapi('OverturnAttentionItemResponse');

/** GET /api/runs/attention/overturns query params. */
export const attentionOverturnsQuerySchema = z.object({
  project: z.string().optional(),
  all: z.enum(['true', 'false']).optional(),
  label: z.union([z.string(), z.array(z.string())]).optional(),
  since: z.string().min(1).optional(),
});

const overturnCountSchema = z.object({
  answered: z.number().int().nonnegative(),
  overturned: z.number().int().nonnegative(),
  overturnRate: z.number(),
});

/** GET /api/runs/attention/overturns response. */
export const attentionOverturnsResponseSchema = z
  .object({
    totals: overturnCountSchema,
    byAnswerer: z.array(
      overturnCountSchema.extend({ answerer: attentionAnswererSchema.nullable() })
    ),
    byLabel: z.array(
      overturnCountSchema.extend({ key: attentionLabelKeySchema, value: z.string() })
    ),
  })
  .openapi('AttentionOverturnsResponse');

import { OpenAPIHono, z } from '@hono/zod-openapi';
import { aliasNameError } from '@archon/workflows/model-validation';
import { workflowRunConfigLayerSchema } from '@archon/workflows/schemas/run-config';
import { MAX_FILES_PER_MESSAGE, MAX_UPLOAD_BYTES } from '../api-message-dispatch';
import {
  START_REFUSAL_KINDS,
  type StartRefusalKind,
} from '@archon/core/operations/workflow/launch-outcome';
import { errorSchema } from './common.schemas';
import { tierFields } from './config.schemas';
import { dispatchResponseSchema } from './conversation.schemas';

/**
 * The raw run config spellings HTTP accepts, as published. Documentation only: the core
 * parser, parseWorkflowRunConfig, owns the raw config rules for the CLI and HTTP alike, with
 * their normalization and provider-registry validation, and the route tests hold the two
 * together. Reuses the engine's nested structural constraints.
 */
export const workflowRunLaunchConfigShape = workflowRunConfigLayerSchema
  .omit({ docsPath: true, envVars: true })
  .extend({
    defaultAssistant: workflowRunConfigLayerSchema.shape.assistant,
    docs: z.object({ path: workflowRunConfigLayerSchema.shape.docsPath }).strict().optional(),
    env: workflowRunConfigLayerSchema.shape.envVars,
  });

type DocumentSchema = NonNullable<
  NonNullable<ReturnType<OpenAPIHono['getOpenAPIDocument']>['components']>['schemas']
>[string];

/** `schema` as the server's OpenAPI document renders it. */
function renderedSchema(schema: z.ZodType): Exclude<DocumentSchema, { $ref: string }> {
  const app = new OpenAPIHono();
  app.openAPIRegistry.register('Rendered', schema);
  const rendered = app.getOpenAPIDocument({ openapi: '3.0.0', info: { title: '', version: '' } })
    .components?.schemas?.Rendered;
  if (!rendered || '$ref' in rendered) throw new Error('OpenAPI rendering lost the schema');
  return rendered;
}

/**
 * The launch body's `config`: any value at runtime, so parseWorkflowRunConfig is its only
 * judge; published as the raw config shape.
 */
export const workflowRunLaunchConfigSchema = z.unknown().openapi('WorkflowRunLaunchConfig', {
  ...renderedSchema(workflowRunLaunchConfigShape),
  description:
    'Sparse raw run configuration. Use assistant or defaultAssistant, never both. Provider names, model presets and assistants settings are validated against the live provider registry.',
  not: { required: ['assistant', 'defaultAssistant'] },
});

const modelSpecSchema = z.string().trim().min(1);
// Keys are checked by the engine's alias-name rule on the map, not the key schema: a key
// schema's own message is replaced by zod's generic 'Invalid key in record'.
const aliasesSchema = z.record(z.string(), modelSpecSchema).superRefine((aliases, ctx) => {
  for (const name of Object.keys(aliases)) {
    const error = aliasNameError(name);
    if (error !== null) ctx.addIssue({ code: 'custom', path: [name], message: error });
  }
});
const sharedLaunchSchema = z.object({
  conversationId: z.string().min(1),
  // May be empty, as on the CLI: the workflow's declared inputs decide what a start needs.
  message: z.string(),
  inputs: z.record(z.string(), z.string()).nullable().optional(),
  tiers: z.object(tierFields(modelSpecSchema.optional())).strict().nullable().optional(),
  aliases: aliasesSchema.nullable().optional(),
  config: workflowRunLaunchConfigSchema.optional(),
  adopt_run_id: z.string().min(1).optional(),
  supersedes_run_id: z.string().min(1).optional(),
  // The CLI's --config reads a path; over HTTP the server never reads a caller-named path.
  configPath: z
    .never({ error: 'configPath is not supported; send validated config content' })
    .optional()
    .openapi({
      // `not: {}` forbids any value; the empty enum makes generated clients type it `never`.
      type: 'string',
      not: {},
      enum: [],
      description:
        'Not supported. HTTP callers cannot ask the server to read a filesystem path; send config content.',
    }),
});

/** Refuse a body naming both continuation targets, and publish the same rule. */
function exclusiveContinuation<
  T extends z.ZodType<{ adopt_run_id?: string; supersedes_run_id?: string }>,
>(schema: T, name: string, description: string) {
  return schema
    .refine(body => !(body.adopt_run_id && body.supersedes_run_id), {
      message: 'adopt_run_id and supersedes_run_id are mutually exclusive',
      path: ['supersedes_run_id'],
    })
    .openapi(name, { description, not: { required: ['adopt_run_id', 'supersedes_run_id'] } });
}

/** The launch body. */
export const workflowRunLaunchJsonSchema = exclusiveContinuation(
  sharedLaunchSchema,
  'WorkflowRunLaunchJson',
  'Launch a workflow. adopt_run_id and supersedes_run_id are mutually exclusive.'
);

/**
 * A form field carrying `schema`'s value JSON-encoded, since a form field can only be a string.
 * Published as that string; parsing decodes it and checks the value with `schema`. A malformed
 * field is refused rather than dropped, which would start the run without what the caller sent.
 */
export function jsonFormField<T extends z.ZodType>(schema: T) {
  return z
    .string()
    .transform((raw, ctx): unknown => {
      try {
        return JSON.parse(raw);
      } catch {
        ctx.addIssue({ code: 'custom', message: 'must be JSON-encoded' });
        return z.NEVER;
      }
    })
    .pipe(schema)
    .optional();
}

/** The launch body as a form: the JSON body's fields, objects JSON-encoded, plus file parts. */
export const workflowRunLaunchMultipartSchema = exclusiveContinuation(
  sharedLaunchSchema.extend({
    conversationId: sharedLaunchSchema.shape.conversationId.regex(/^[\w-]+$/),
    inputs: jsonFormField(sharedLaunchSchema.shape.inputs).openapi({
      description: 'JSON encoding of WorkflowRunLaunchJson.inputs.',
    }),
    tiers: jsonFormField(sharedLaunchSchema.shape.tiers).openapi({
      description: 'JSON encoding of WorkflowRunLaunchJson.tiers.',
    }),
    aliases: jsonFormField(sharedLaunchSchema.shape.aliases).openapi({
      description: 'JSON encoding of WorkflowRunLaunchJson.aliases.',
    }),
    config: jsonFormField(sharedLaunchSchema.shape.config).openapi({
      description: 'JSON encoding of WorkflowRunLaunchConfig.',
    }),
    files: z
      .array(
        z
          .instanceof(File, { error: 'must be a file part' })
          .openapi({ type: 'string', format: 'binary' })
      )
      .max(MAX_FILES_PER_MESSAGE)
      .optional()
      .openapi({
        description: `Repeated files parts, each at most ${MAX_UPLOAD_BYTES} bytes. Upload MIME type restrictions apply.`,
      }),
  }),
  'WorkflowRunLaunchMultipart',
  'Launch a workflow with file attachments. adopt_run_id and supersedes_run_id are mutually exclusive.'
);

/**
 * POST /api/workflows/{name}/run 200: the dispatch fields, and `runId` once the start created
 * or continued its run. A start queued behind another turn has no `runId`: its outcome
 * arrives on the conversation when it runs.
 */
export const workflowRunLaunchResponseSchema = dispatchResponseSchema
  .extend({ runId: z.string().optional() })
  .openapi('WorkflowRunLaunchResponse');
export type WorkflowRunLaunchResponse = z.infer<typeof workflowRunLaunchResponseSchema>;

/**
 * The status each refusal the dispatch gives before any run exists answers with. 400: the
 * request cannot start here. 409: it conflicts with runs the conversation already holds.
 * 500: the start failed, such as on a source that could not be captured.
 */
export const START_REFUSAL_STATUS = {
  no_project: 400,
  workflow_unavailable: 400,
  missing_inputs: 400,
  gate_refused: 400,
  access_refused: 400,
  continuation_refused: 409,
  resume_offered: 409,
  source_unavailable: 500,
  start_failed: 500,
} as const satisfies Record<StartRefusalKind, 400 | 409 | 500>;

/** POST /api/workflows/{name}/run 400, 409 and 500 body. */
export const workflowRunLaunchErrorSchema = z
  .object({
    ...errorSchema.shape,
    /** Set when the dispatch refused the start and no run exists. */
    refusal: z
      .discriminatedUnion('kind', [
        z.object({
          kind: z.literal('missing_inputs'),
          /** The required inputs that had no value, for a form to mark. */
          inputs: z.array(z.string()),
        }),
        z.object({
          kind: z.enum(START_REFUSAL_KINDS).exclude(['missing_inputs']),
        }),
      ])
      .openapi('StartRefusal')
      .optional(),
  })
  .openapi('WorkflowRunLaunchError');
export type WorkflowRunLaunchError = z.infer<typeof workflowRunLaunchErrorSchema>;

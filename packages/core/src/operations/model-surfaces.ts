/**
 * What a model reads: the record surfaces whose replies go into a model's transcript (the chat
 * agent's operation tools and the MCP tools), and which operations a model may call. An
 * operation that answers with a secret is neither offered on them nor run through them, so the
 * secret never reaches a model; one called there anyway is refused `surface_unsupported`. A new
 * model-facing surface is one entry here.
 */
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import { z } from 'zod';
import type { OperationDeclaration } from './operation';

export const MODEL_SURFACES = {
  chat: 'chat_tool',
  mcp: 'mcp',
} as const satisfies Record<string, RecordSurface>;

const modelSurfaces: ReadonlySet<RecordSurface> = new Set(Object.values(MODEL_SURFACES));

/** Whether what `via` answers is read into a model's transcript. */
export function readsIntoModel(via: RecordSurface): boolean {
  return modelSurfaces.has(via);
}

/**
 * Whether a model may call the operation: every catalog a model reads filters on it, and
 * `invokeOperation` refuses on a model surface what it excludes.
 */
export function modelMayCall(declaration: OperationDeclaration): boolean {
  return declaration.answersWithSecret !== true;
}

/**
 * The operation answers with a secret and the caller came through a surface a model reads
 * (`answersWithSecret`); `invokeOperation` refuses it before the input is read.
 */
export const surfaceUnsupportedRefusalSchema = z.object({
  code: z.literal('surface_unsupported'),
  message: z.string(),
});
export type SurfaceUnsupportedRefusal = z.infer<typeof surfaceUnsupportedRefusalSchema>;

/** For the set of an entry that answers with a secret, beside {@link surfaceUnsupportedRefusalSchema}. */
export const surfaceUnsupportedRefusals = {
  surface_unsupported: {
    kind: 'invalid',
    meaning:
      "The operation answers with a secret, and a model reads this surface's answers. Run it on the CLI or over HTTP.",
  },
} as const;

/**
 * The refusal of an entry that answers with a secret, called through a surface a model reads,
 * worded from its declaration as `adminOnlyRefusal` is.
 */
export function surfaceUnsupportedRefusal(
  declaration: OperationDeclaration
): SurfaceUnsupportedRefusal {
  return {
    code: 'surface_unsupported',
    message: `${declaration.name} answers with a secret that would stay in a model's transcript; run it on the CLI or over HTTP (on the CLI: \`archon ${declaration.cli.command.join(' ')}\`).`,
  };
}

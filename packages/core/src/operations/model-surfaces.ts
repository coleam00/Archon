/**
 * What a model reads: the record surfaces whose replies go into a model's transcript (the chat
 * agent's operation tools and the MCP tools), and which operations a model may call. An
 * operation that answers with a secret, or takes one, is neither offered on them nor run through
 * them, so no secret stays in a transcript; one called there anyway is refused `surface_unsupported`. A new
 * model-facing surface is one entry here.
 */
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import { z } from 'zod';
import type { OperationDeclaration, Refusal } from './operation';

export const MODEL_SURFACES = {
  chat: 'chat_tool',
  mcp: 'mcp',
} as const satisfies Record<string, RecordSurface>;

const modelSurfaces: ReadonlySet<RecordSurface> = new Set(Object.values(MODEL_SURFACES));

/** Whether what `via` answers is read into a model's transcript. */
export function readsIntoModel(via: RecordSurface): boolean {
  return modelSurfaces.has(via);
}

/** Whether one of the operation's inputs is a secret (`CliFlagKind`). */
function takesSecret({ cli }: OperationDeclaration): boolean {
  return Object.values(cli.input).some(input => input?.kind === 'secret');
}

/**
 * Whether a model may call the operation: every catalog a model reads filters on it, and
 * `invokeOperation` refuses on a model surface what it excludes.
 */
export function modelMayCall(declaration: OperationDeclaration): boolean {
  return declaration.answersWithSecret !== true && !takesSecret(declaration);
}

/**
 * The operation answers with a secret or takes one, and the caller came through a surface a model
 * reads (`modelMayCall`); `invokeOperation` refuses it before the input is read.
 */
export const surfaceUnsupportedRefusalSchema = z.object({
  code: z.literal('surface_unsupported'),
  message: z.string(),
});
export type SurfaceUnsupportedRefusal = z.infer<typeof surfaceUnsupportedRefusalSchema>;

/** For the set of an entry a model may not call, beside {@link surfaceUnsupportedRefusalSchema}. */
export const surfaceUnsupportedRefusals = {
  surface_unsupported: {
    kind: 'invalid',
    meaning:
      "The operation answers with a secret or takes one, which would stay in a model's transcript on this surface. Run it on the CLI or over HTTP.",
  },
} as const;

/**
 * The refusal of an entry a model may not call, called through a surface a model reads, worded from its declaration as `adminOnlyRefusal` is.
 */
export function surfaceUnsupportedRefusal(
  declaration: OperationDeclaration
): SurfaceUnsupportedRefusal {
  const carries = takesSecret(declaration) ? 'takes' : 'answers with';
  return {
    code: 'surface_unsupported',
    message: `${declaration.name} ${carries} a secret that would stay in a model's transcript; run it on the CLI or over HTTP (on the CLI: \`archon ${declaration.cli.command.join(' ')}\`).`,
  };
}

/** Whether `D` answers with a secret or takes one: `modelMayCall`, as a type. */
export type CarriesSecret<D extends OperationDeclaration> = D extends { answersWithSecret: true }
  ? true
  : [Extract<D['cli']['input'][keyof D['cli']['input']], { kind: 'secret' }>] extends [never]
    ? false
    : true;

/**
 * Whether the refusals fit a declaration that answers with a secret or takes one:
 * `invokeOperation` refuses it on a model surface with `surface_unsupported`, so its set must
 * carry that code.
 */
export type SecretRefusals<D extends OperationDeclaration, R extends Refusal> =
  CarriesSecret<D> extends true
    ? SurfaceUnsupportedRefusal extends R
      ? unknown
      : 'an entry that carries a secret needs a refusal set with surfaceUnsupportedRefusalSchema'
    : unknown;

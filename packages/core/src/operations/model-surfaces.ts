/**
 * What a model reads: the record surfaces whose replies go into a model's transcript (the chat
 * agent's operation tools and the MCP tools), and which operations a model may call. An
 * operation that answers with a secret is neither offered on them nor run through them, so the
 * secret never reaches a model. A new model-facing surface is one entry here.
 */
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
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

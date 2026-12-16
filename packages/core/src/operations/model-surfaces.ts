/**
 * The record surfaces whose replies go into a model's transcript: the chat agent's operation
 * tools and the MCP tools. An operation that answers with a secret refuses on them, so the
 * secret never reaches a model. A new model-facing surface is one entry here.
 */
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';

export const MODEL_SURFACES = {
  chat: 'chat_tool',
  mcp: 'mcp',
} as const satisfies Record<string, RecordSurface>;

const modelSurfaces: ReadonlySet<RecordSurface> = new Set(Object.values(MODEL_SURFACES));

/** Whether what `via` answers is read into a model's transcript. */
export function readsIntoModel(via: RecordSurface): boolean {
  return modelSurfaces.has(via);
}

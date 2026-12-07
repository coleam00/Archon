import { z } from 'zod';

/** Exact install settings shown to the editor when it validated a Codex model/effort pair. */
export const expectedCodexDefaultsSchema = z.object({
  model: z.string().nullable(),
  modelReasoningEffort: z.string().nullable(),
});
export type ExpectedCodexDefaults = z.infer<typeof expectedCodexDefaultsSchema>;

export class CodexDefaultsConflictError extends Error {
  constructor() {
    super(
      'Codex model or reasoning effort changed since these settings were loaded. Reload Settings and retry.'
    );
    this.name = 'CodexDefaultsConflictError';
  }
}

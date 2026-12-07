/**
 * Per-variant capability flags: how each variant relates to AI fields and
 * pausing, so the editor can gate UI affordances.
 */
import type { VariantId } from '../types';

export interface VariantCapabilities {
  /** Whether the variant invokes a provider and so honors AI fields (model, tools, …). */
  honorsAiFields: boolean;
  /** Approval nodes pause the run until a human answers. */
  pausesRun?: boolean;
}

export const VARIANT_CAPABILITIES: Record<VariantId, VariantCapabilities> = {
  prompt: { honorsAiFields: true },
  command: { honorsAiFields: true },
  // Loop forwards model/provider to each iteration's AI call.
  loop: { honorsAiFields: true },
  // Approval is a human gate; it makes no provider call (no AI fields).
  approval: { honorsAiFields: false, pausesRun: true },
  wait: { honorsAiFields: false },
  // bash/script/cancel make no provider call — AI fields are meaningless on them.
  bash: { honorsAiFields: false },
  script: { honorsAiFields: false },
  cancel: { honorsAiFields: false },
};

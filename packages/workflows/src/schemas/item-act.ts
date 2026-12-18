/**
 * An operator's act on an item outside any run: recording or withdrawing a ruling, recording
 * or withdrawing a link, answering or withdrawing an ask. Each records who did it when they say,
 * how their name was established, through which surface and when.
 */
import { z } from 'zod';
import { recordSurfaceSchema } from './record-surface';
import {
  attentionAnswererProofSchema,
  attentionAnsweringRunSchema,
  storedAttentionAnswererSchema,
  type AttentionAnswerer,
  type AttentionAnswererProof,
} from './run-wait';

/** Who acted, through which surface and when. */
export const itemActFields = {
  at: z.string().datetime(),
  via: recordSurfaceSchema,
  /** Null when nobody said who they were. */
  by: storedAttentionAnswererSchema.nullable(),
  /** How `by`'s name was established; null when the record does not say. */
  byProof: attentionAnswererProofSchema.nullable(),
  /** The run and node the call came from, reported by its environment and not verified. */
  fromRun: attentionAnsweringRunSchema.nullable(),
};

/** Who an act is recorded as coming from, and how that name was established (`answererOf`). */
export interface ItemActor {
  by: AttentionAnswerer | null;
  byProof: AttentionAnswererProof | null;
}

/** Who acts on an item, as the surface resolved them; the store adds the time. */
export interface ItemAct extends ItemActor {
  via: z.infer<typeof recordSurfaceSchema>;
  fromRun: z.infer<typeof attentionAnsweringRunSchema> | null;
}

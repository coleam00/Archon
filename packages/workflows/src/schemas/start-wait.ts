import { z } from 'zod';

/**
 * Key under which a pending start records what it waits for, written while it waits and
 * removed by the claim that makes it `running`: `{ kind, heldBy?, since }`. `heldBy` is the
 * run that holds what the start waits for, when one does; `since` is when it began waiting for
 * that. It says why a run is still `pending` to every reader of the run row (the run APIs,
 * the item read, the console). A cancelled or failed start may keep it, so it is read only
 * on a pending run (`readStartWait`).
 */
export const START_WAIT_METADATA_KEY = 'start_wait';

/**
 * What a waiting start waits for. `install_hold` is a start only the install hold keeps, the
 * value every binary since the install hold writes and reads; `hold` is one a project or item
 * hold keeps, which a binary older than those holds reads as none.
 */
export const startWaitKinds = [
  'checkout',
  'resource',
  'item',
  'install_hold',
  'hold',
  'run_limit',
] as const;

// Not strict: a newer binary may add a field, and a kind this build does not know reads as none.
export const startWaitSchema = z
  .object({
    kind: z.enum(startWaitKinds),
    heldBy: z.string().min(1).optional(),
    since: z.string().datetime(),
  })
  .meta({
    id: 'StartWait',
    description:
      'What a pending run waits for, the run that holds it when one does, and since when. Read only on a pending run: a cancelled or failed start may keep it.',
  });
export type StartWait = z.infer<typeof startWaitSchema>;

/** What a pending run waits for; undefined for any other run, or one this build cannot read. */
export function readStartWait(run: {
  status: string;
  metadata: Record<string, unknown> | undefined;
}): StartWait | undefined {
  if (run.status !== 'pending') return undefined;
  const parsed = startWaitSchema.safeParse(run.metadata?.[START_WAIT_METADATA_KEY]);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The file store's run holds (`IResourceStartStore.setRunHold`): one document per held run
 * under `resource/run-holds/`. The file store keeps no other hold (`FileStoreUnsupportedError`).
 * Admission reads them in its transaction (`AdmissionTransaction.heldRuns`), so a held run's
 * slots and checkout stay occupied after it ended, as in the SQL store.
 */
import { join } from 'node:path';
import { z } from 'zod';
import type { Hold } from '../schemas/hold';
import { ENGINE_RECORD_SURFACE } from '../schemas/record-surface';
import { pathFor } from './admission-documents';
import { readJson } from './commit';

/** Unknown keys are dropped on read, so a document a newer binary wrote still reads. */
const runHoldDocumentSchema = z.object({
  runId: z.string(),
  setId: z.string(),
  setBy: z.string(),
  setAt: z.string().datetime(),
  reason: z.string(),
});
export type RunHoldDocument = z.infer<typeof runHoldDocumentSchema>;

export const RUN_HOLDS_KIND = 'run-holds';

export const runHoldPath = (runId: string): string => pathFor(RUN_HOLDS_KIND, runId);

/** The held run's document, or null when none is set. `documents` are the transaction's own writes. */
export async function readRunHold(
  root: string,
  runId: string,
  documents: Record<string, unknown> = {}
): Promise<RunHoldDocument | null> {
  const path = runHoldPath(runId);
  const raw = path in documents ? documents[path] : await readJson(join(root, path));
  return raw === undefined || raw === null ? null : runHoldDocumentSchema.parse(raw);
}

/** Every run hold document in `paths` (`documentPaths(root, RUN_HOLDS_KIND)`), oldest first. */
export async function readRunHolds(
  root: string,
  paths: readonly string[]
): Promise<RunHoldDocument[]> {
  const rows: RunHoldDocument[] = [];
  for (const path of paths) {
    const raw = await readJson(join(root, path));
    if (raw !== undefined) rows.push(runHoldDocumentSchema.parse(raw));
  }
  return rows.sort((a, b) => a.setAt.localeCompare(b.setAt) || a.runId.localeCompare(b.runId));
}

export function newRunHold(runId: string, reason: string): RunHoldDocument {
  return {
    runId,
    setId: crypto.randomUUID(),
    setBy: ENGINE_RECORD_SURFACE,
    setAt: new Date().toISOString(),
    reason,
  };
}

export function runHoldOf(row: RunHoldDocument): Hold {
  return {
    id: row.setId,
    target: { scope: 'run', runId: row.runId },
    setBy: row.setBy,
    setAt: row.setAt,
    reason: row.reason,
    setId: row.setId,
    until: null,
  };
}

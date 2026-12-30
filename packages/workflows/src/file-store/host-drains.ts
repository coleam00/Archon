/**
 * Each host's latest drain outcome in the file store, one document per host that ever
 * failed (`IResourceStartStore.recordHostDrain`). The SQL stores keep the same rules in
 * `remote_agent_host_drains`.
 */
import { join } from 'node:path';
import { z } from 'zod';
import type { FailedHostDrain, IResourceStartStore } from '../resource-start-store';
import { pathFor } from './admission-documents';
import type { AdmissionQuery, AdmissionWrite } from './admission-receipts';
import { documentPaths } from './admission-transaction';
import { readJson } from './commit';

// Loose, so a newer binary can add a key without making the document unreadable here.
const hostDrainSchema = z.looseObject({
  hostId: z.string(),
  outcome: z.enum(['ok', 'failed']),
  cause: z.string().nullable(),
  outcomeAt: z.string(),
});

export function createHostDrainOperations(
  root: string,
  write: AdmissionWrite,
  query: AdmissionQuery
): Pick<IResourceStartStore, 'recordHostDrain' | 'listFailedHostDrains'> {
  return {
    recordHostDrain: ({ hostId, failure }) =>
      write(async tx => {
        const path = pathFor('drains', hostId);
        const row = await tx.read(path, hostDrainSchema);
        // A success writes only to end a recorded failure.
        if (failure === null && row?.outcome !== 'failed') return;
        // A failure that repeats keeps the time the host started failing.
        const outcomeAt =
          failure !== null && row?.outcome === 'failed' ? row.outcomeAt : new Date().toISOString();
        tx.documents[path] = {
          ...row,
          hostId,
          outcome: failure === null ? 'ok' : 'failed',
          cause: failure?.cause ?? null,
          outcomeAt,
        };
      }),
    listFailedHostDrains: () =>
      query(async () => {
        const failed: FailedHostDrain[] = [];
        for (const path of await documentPaths(root, 'drains')) {
          const row = hostDrainSchema.parse(await readJson(join(root, path)));
          if (row.outcome === 'failed' && row.cause !== null)
            failed.push({ hostId: row.hostId, cause: row.cause, failedAt: row.outcomeAt });
        }
        return failed;
      }),
  };
}

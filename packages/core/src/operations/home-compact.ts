/**
 * Compact the install's SQLite store: an operator operation, the implementation of its
 * declaration in `./operator-declarations`, in the backup family's refusals.
 *
 * Retention deletes rows, but a SQLite file keeps its size until it is rewritten. Compact
 * rewrites it in place (`compactSqlite`) only while nothing uses the store, as `./home-quiet`
 * decides for restore too, and under the install hold it claims there and withdraws after. It
 * never marks a run. Every refusal is decided before anything is written, so a refused compact
 * leaves the store as it was. Over HTTP a server holds the store, so it always refuses there.
 */
import { stat } from 'node:fs/promises';
import { createLogger, getArchonHome, type ArchonStoreKind } from '@archon/paths';
import { z } from 'zod';
import { getSqliteDbPath } from '../db/connection';
import type { HomeBackupDeps } from './home-backup-install';
import { backupRefusals, refuse } from './home-backup-refusal';
import { claimQuietHome, quietHomeRefusal, releaseQuietHome } from './home-quiet';
import { operationOver } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { compactSqlite } from './sqlite-backup';

let cachedLog: ReturnType<typeof createLogger> | undefined;
const log = (): ReturnType<typeof createLogger> =>
  (cachedLog ??= createLogger('operations.home-compact'));

export const compactHomeInputSchema = z.strictObject({});

const sizeSchema = z.object({ bytes: z.number() });

export const compactHomeResultSchema = z.object({
  database: z.string(),
  /** The database file and its WAL, before and after the rewrite. */
  before: sizeSchema,
  after: sizeSchema,
  quickCheck: z.literal('ok'),
});
export type CompactHomeResult = z.infer<typeof compactHomeResultSchema>;

/** The refusal for a store that is not a SQLite file, or undefined for SQLite. */
function compactStoreRefusal(store: ArchonStoreKind) {
  if (store === 'postgresql')
    return refuse({
      code: 'store_not_compactable',
      store,
      message:
        'The install uses PostgreSQL. Archon does not compact PostgreSQL: your database tools or provider own VACUUM.',
    });
  if (store === 'files')
    return refuse({
      code: 'store_not_compactable',
      store,
      message: 'The install uses the file store, which has no database file to compact.',
    });
  return undefined;
}

/** The bytes of the database file and its WAL, which holds pages not yet in the file. */
async function storeBytes(path: string): Promise<number> {
  const wal = await stat(`${path}-wal`).catch((error: NodeJS.ErrnoException) => {
    // No WAL file holds no pages; any other error is a failure, not a size.
    if (error.code === 'ENOENT') return { size: 0 };
    throw error;
  });
  return (await stat(path)).size + wal.size;
}

const readable = (bytes: number): string =>
  `${String(bytes)} bytes (${(bytes / 1024 / 1024).toFixed(1)} MiB)`;

/** Rewrite the SQLite store to give back the space deleted rows left. */
const backupCompact = operationOver<HomeBackupDeps>()(operatorDeclarations.backupCompact, {
  input: compactHomeInputSchema,
  result: compactHomeResultSchema,
  refusals: {
    set: backupRefusals,
    codes: [
      'store_not_compactable',
      'store_absent',
      'disk_insufficient',
      'server_running',
      'waker_may_run',
      'install_held',
      'runs_live',
      'store_in_use',
      'store_unreadable',
    ],
  },
  run: async (deps, _input, actor, via) => {
    const storeRefused = compactStoreRefusal(await deps.install.storeKind());
    if (storeRefused) return storeRefused;
    const database = getSqliteDbPath();
    const quiet = await quietHomeRefusal('compact', deps.install.now());
    if (!quiet.ok) return quiet;
    if (!quiet.hasStore)
      return refuse({
        code: 'store_absent',
        message: `There is no database at ${database} yet, so there is nothing to compact.`,
      });

    // The rewrite goes through the WAL whole before the checkpoint shrinks the file, so the
    // volume needs about the store's size free.
    const before = await storeBytes(database);
    const free = await deps.install.freeBytes(getArchonHome());
    if (free < before)
      return refuse({
        code: 'disk_insufficient',
        freeBytes: free,
        neededBytes: before,
        message: `Compacting ${database} needs about ${readable(before)} free on its volume, and ${readable(free)} is free. Free space there, then run compact again.`,
      });

    const claimed = await claimQuietHome('compact', {
      now: () => deps.install.now(),
      actor,
      via,
      reason: 'archon home compact',
      hasStore: true,
    });
    if (!claimed.ok) return claimed;
    try {
      const verdict = await compactSqlite(database);
      if (verdict !== 'ok')
        throw new Error(`quick_check on the compacted store reported: ${verdict}`);
    } finally {
      // VACUUM bumps SQLite's schema cookie, which the store's schema fingerprint includes. The
      // withdrawal opens the store read-write, which records the fingerprint again, so a
      // read-only command still opens the store afterwards.
      await releaseQuietHome(claimed.setId);
    }

    const after = await storeBytes(database);
    log().info({ beforeBytes: before, afterBytes: after }, 'home.compact_completed');
    return {
      ok: true,
      result: {
        database,
        before: { bytes: before },
        after: { bytes: after },
        quickCheck: 'ok' as const,
      },
    };
  },
});

/** The compact operation, an entry on the operator table. */
export const homeCompactOperationEntries = { backupCompact } as const;

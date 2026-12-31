/**
 * Restore the install from a backup `backupList` reports: an operator operation, the
 * implementation of its declaration in `./operator-declarations`, in the backup family's
 * refusals.
 *
 * Restore runs only while nothing uses the store, as `./home-quiet` decides, and claims the home
 * there before the swap. It never marks a run. Over HTTP a server holds the store, so it always
 * refuses there.
 *
 * It never destroys current state: everything it replaces is moved into
 * `<home>/restores/<stamp>/replaced/`. The backup is staged inside the same directory first, so
 * every move of the swap is a `rename` within the home. Every refusal but a failed database
 * copy is decided before anything is written.
 */
import { chmod, copyFile, mkdir, readdir, rename, rm, rmdir, stat } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { createLogger, getArchonHome } from '@archon/paths';
import { HOME_ENTRIES, homeBackupSources } from '@archon/paths/home-backup';
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import { z } from 'zod';
import { listLiveRuns } from '../workflows/live-runs';
import {
  absolutePath,
  BACKUP_PREFIX,
  copyDatabase,
  DATABASE_FILE,
  exists,
  FILES_DIR,
  OWNER_ONLY_DIR,
  OWNER_ONLY_FILE,
  readBackupAt,
  storeRefusal,
  type HomeBackupManifest,
} from './home-backup';
import type { HomeBackupDeps } from './home-backup-install';
import { backupRefusals, refuse } from './home-backup-refusal';
import { claimQuietHome, installHold, quietHomeRefusal, storeReader } from './home-quiet';
import { operationOver } from './operation';
import { operatorDeclarations } from './operator-declarations';
import type { RunActor } from './run-authorization';

let cachedLog: ReturnType<typeof createLogger> | undefined;
const log = (): ReturnType<typeof createLogger> =>
  (cachedLog ??= createLogger('operations.home-restore'));

const RESTORES_DIR = 'restores';
/** The database and the sidecars a SQLite store keeps beside it while open. */
const DATABASE_FILES = [DATABASE_FILE, `${DATABASE_FILE}-wal`, `${DATABASE_FILE}-shm`] as const;

export const restoreHomeInputSchema = z.strictObject({
  backup: absolutePath.describe(
    'The absolute path of a backup directory, as the backup list names it'
  ),
});

export const restoreHomeResultSchema = z.object({
  backup: z.string(),
  takenAt: z.string(),
  /** The home the backup was taken from, which may not be this one. */
  fromHome: z.string(),
  database: z.object({ quickCheck: z.literal('ok'), bytes: z.number() }),
  /** The files put back into the home, by where they are now. */
  files: z.array(z.object({ name: z.string(), secret: z.boolean(), path: z.string() })),
  /** Files the backup holds from outside the home, and whether each was put back. */
  external: z.array(
    z.object({
      name: z.string(),
      path: z.string(),
      restored: z.boolean(),
      reason: z.string().optional(),
    })
  ),
  /** Where everything restore replaced is kept, or null when it replaced nothing. */
  replaced: z.string().nullable(),
  /** What the restored store records: a hold the backup carried, and runs it records as live. */
  restoredStore: z.object({
    hold: z.object({ setBy: z.string(), setAt: z.string() }).nullable(),
    runs: z.object({ live: z.array(z.string()), paused: z.number() }),
  }),
});
export type RestoreHomeResult = z.infer<typeof restoreHomeResultSchema>;

type ManifestFile = HomeBackupManifest['files'][number];

/** The refusal for a backup that does not read whole, or the manifest it holds. */
async function readRestorable(backup: string) {
  const read = await readBackupAt(backup);
  if (read.kind === 'missing')
    return refuse({
      code: 'backup_missing',
      message: `There is no backup directory at ${backup}. Pick one backupList lists (on the CLI: \`archon home backups\`).`,
    });
  const unreadable = (reason: string) =>
    refuse({
      code: 'backup_unreadable',
      reason,
      message: `${backup} is not a backup restore can read: ${reason}. Pick one backupList lists (on the CLI: \`archon home backups\`).`,
    });
  if (!basename(backup).startsWith(BACKUP_PREFIX))
    return unreadable(`its name does not start with ${BACKUP_PREFIX}`);
  if (read.kind === 'unreadable') return unreadable(read.reason);
  const missing = [
    ...(read.databasePresent ? [] : [DATABASE_FILE]),
    ...read.manifest.files.flatMap((file, index) => (read.filesPresent[index] ? [] : [file.name])),
  ];
  if (missing.length > 0)
    return refuse({
      code: 'backup_incomplete',
      missing,
      message: `In the backup at ${backup}, ${missing.join(', ')} is missing or no longer what its manifest records, so restore would put back only part of it. Nothing was changed.`,
    });
  return { ok: true as const, manifest: read.manifest };
}

/** Whether a manifest file lives outside the home: placed at its original path, if at all. */
const isExternal = (file: ManifestFile): boolean =>
  file.originalPath !== undefined || file.stored.startsWith(`external${sep}`);

/**
 * The path, relative to the home, that the swap moves for `stored`: the whole top-level entry
 * when it is one the backup copies, else the file itself (a file the environment names).
 */
function swapUnit(stored: string): string {
  const top = stored.split(sep)[0] ?? stored;
  const entry = Object.hasOwn(HOME_ENTRIES, top)
    ? HOME_ENTRIES[top as keyof typeof HOME_ENTRIES]
    : undefined;
  return entry?.backup === 'copy' ? top : stored;
}

/**
 * Copy the items the backup wrote for `file` from `backup` into `staged`, each with the mode it
 * had in the home. A secret item is owner-only whatever it had. An item from a backup that
 * recorded no mode keeps the default, owner-only when secret.
 */
async function stageFile(backup: string, staged: string, file: ManifestFile): Promise<void> {
  const parentMode = file.secret ? OWNER_ONLY_DIR : undefined;
  for (const item of file.items) {
    const dest = join(staged, item.path);
    if (item.type === 'dir') await mkdir(dest, { recursive: true, mode: parentMode });
    else {
      await mkdir(dirname(dest), { recursive: true, mode: parentMode });
      await copyFile(join(backup, FILES_DIR, item.path), dest);
    }
  }
  if (process.platform === 'win32') return;
  // Directories last and deepest first, so a directory without write access is set only once
  // everything inside it is staged.
  for (const item of [...file.items].reverse()) {
    const owner = item.type === 'dir' ? OWNER_ONLY_DIR : OWNER_ONLY_FILE;
    const mode = file.secret ? owner : item.mode;
    if (mode !== undefined) await chmod(join(staged, item.path), mode);
  }
}

/** Move `from` to `to` when `from` exists, creating `to`'s parent; whether it moved. */
async function moveIfPresent(from: string, to: string): Promise<boolean> {
  if (
    !(await stat(from).then(
      () => true,
      () => false
    ))
  )
    return false;
  await mkdir(dirname(to), { recursive: true, mode: OWNER_ONLY_DIR });
  await rename(from, to);
  return true;
}

/** Put the files the backup holds from outside the home back where they came from. */
async function placeExternal(
  backup: string,
  files: readonly ManifestFile[]
): Promise<RestoreHomeResult['external']> {
  const placed: RestoreHomeResult['external'] = [];
  for (const file of files) {
    const held = join(backup, FILES_DIR, file.stored);
    if (file.originalPath === undefined) {
      placed.push({
        name: file.name,
        path: held,
        restored: false,
        reason: 'set inline in the environment: it comes back with .env when .env set it',
      });
      continue;
    }
    if (await exists(file.originalPath)) {
      placed.push({
        name: file.name,
        path: file.originalPath,
        restored: false,
        reason: 'a file exists there',
      });
      continue;
    }
    await mkdir(dirname(file.originalPath), { recursive: true, mode: OWNER_ONLY_DIR });
    await copyFile(held, file.originalPath);
    if (process.platform !== 'win32') await chmod(file.originalPath, OWNER_ONLY_FILE);
    placed.push({ name: file.name, path: file.originalPath, restored: true });
  }
  return placed;
}

/**
 * Replace the home's database and operator files with the staged ones, moving what was there
 * into `replaced`. The home's operator entries end up exactly the backup's.
 */
async function swap(
  home: string,
  staged: string,
  replaced: string,
  units: readonly string[]
): Promise<void> {
  for (const name of DATABASE_FILES) await moveIfPresent(join(home, name), join(replaced, name));
  await rename(join(staged, DATABASE_FILE), join(home, DATABASE_FILE));
  const sidelined = new Set([...homeBackupSources(home).map(source => source.stored), ...units]);
  for (const unit of sidelined) await moveIfPresent(join(home, unit), join(replaced, unit));
  for (const unit of units) await moveIfPresent(join(staged, unit), join(home, unit));
}

/** Remove a work directory restore made, and `restores/` with it when nothing else is there. */
async function discard(work: string): Promise<void> {
  await rm(work, { recursive: true, force: true });
  const restores = dirname(work);
  if ((await readdir(restores)).length === 0) await rmdir(restores);
}

/**
 * Every refusal decided before anything is written: the store kind, the backup, then
 * whatever may use the store. Nothing opens the store for writes here, so a refused restore
 * leaves the home as it was. `hasStore` is false when the home has no store to hold.
 */
async function preflight(deps: HomeBackupDeps, backup: string) {
  const storeRefused = storeRefusal(await deps.install.storeKind());
  if (storeRefused) return storeRefused;
  const restorable = await readRestorable(backup);
  if (!restorable.ok) return restorable;
  const quiet = await quietHomeRefusal('restore', deps.install.now());
  if (!quiet.ok) return quiet;
  return { ok: true as const, manifest: restorable.manifest, hasStore: quiet.hasStore };
}

/**
 * Copy the backup's database, checked, and its in-home files into `staged`. On a failed copy or
 * a throw, `work` is removed, so nothing is left in the home.
 */
async function stage(backup: string, work: string, staged: string, inHome: ManifestFile[]) {
  await mkdir(staged, { recursive: true, mode: OWNER_ONLY_DIR });
  try {
    const database = join(backup, DATABASE_FILE);
    const copyRefused = await copyDatabase(database, staged);
    if (copyRefused) {
      await discard(work);
      // copyDatabase speaks for a backup, where the copy is of the home's database.
      return refuse({
        ...copyRefused.refusal,
        message: `The backup's database at ${database} does not read or check (${copyRefused.refusal.message}). Nothing in the home changed. Pick another backup backupList lists (on the CLI: \`archon home backups\`).`,
      });
    }
    for (const file of inHome) await stageFile(backup, staged, file);
    return undefined;
  } catch (error) {
    await discard(work);
    throw error;
  }
}

/**
 * Claim the home for the swap (`claimQuietHome`). On a refusal `work` is removed. Otherwise the
 * hold restore set stays in the store the swap replaces, which nothing opens again.
 */
async function claimStore(
  deps: HomeBackupDeps,
  actor: RunActor,
  via: RecordSurface,
  work: string,
  hasStore: boolean
) {
  const claimed = await claimQuietHome('restore', {
    now: () => deps.install.now(),
    actor,
    via,
    reason: 'archon home restore',
    hasStore,
  });
  if (claimed.ok) return undefined;
  await discard(work);
  return claimed;
}

/**
 * What the restored store records, read through an open as any command makes, which brings a
 * store from an older backup to this schema: a hold the backup carried, and runs it records as
 * live. Restore reports both and changes neither.
 */
async function readRestoredStore(): Promise<RestoreHomeResult['restoredStore']> {
  const reader = storeReader();
  const hold = await installHold(reader);
  return {
    hold: hold ? { setBy: hold.setBy, setAt: hold.setAt } : null,
    runs: await listLiveRuns(reader),
  };
}

/** Restore the install's database and operator files from a backup. */
const backupRestore = operationOver<HomeBackupDeps>()(operatorDeclarations.backupRestore, {
  input: restoreHomeInputSchema,
  result: restoreHomeResultSchema,
  refusals: {
    set: backupRefusals,
    codes: [
      'store_not_copyable',
      'backup_missing',
      'backup_unreadable',
      'backup_incomplete',
      'copy_failed',
      'server_running',
      'waker_may_run',
      'install_held',
      'runs_live',
      'store_in_use',
      'store_unreadable',
    ],
  },
  run: async (deps, input, actor, via) => {
    const checked = await preflight(deps, input.backup);
    if (!checked.ok) return checked;
    const { manifest } = checked;

    const home = getArchonHome();
    const stamp = deps.install.now().toISOString().replace(/[:.]/g, '-');
    const work = join(home, RESTORES_DIR, stamp);
    const staged = join(work, 'staged');
    const replaced = join(work, 'replaced');
    const inHome = manifest.files.filter(file => !isExternal(file));
    const stageRefused = await stage(input.backup, work, staged, inHome);
    if (stageRefused) return stageRefused;
    const claimRefused = await claimStore(deps, actor, via, work, checked.hasStore);
    if (claimRefused) return claimRefused;

    await swap(home, staged, replaced, [...new Set(inHome.map(file => swapUnit(file.stored)))]);
    const external = await placeExternal(input.backup, manifest.files.filter(isExternal));
    await rm(staged, { recursive: true, force: true });
    const keptReplaced = await exists(replaced);
    if (!keptReplaced) await discard(work);

    const files = inHome.map(file => ({
      name: file.name,
      secret: file.secret,
      path: join(home, file.stored),
    }));
    log().info(
      {
        backup: input.backup,
        files: files.length,
        external: external.length,
        replaced: keptReplaced,
      },
      'home.restore_completed'
    );
    return {
      ok: true,
      result: {
        backup: input.backup,
        takenAt: manifest.takenAt,
        fromHome: manifest.install.home,
        database: {
          quickCheck: 'ok' as const,
          bytes: (await stat(join(home, DATABASE_FILE))).size,
        },
        files,
        external,
        replaced: keptReplaced ? replaced : null,
        restoredStore: await readRestoredStore(),
      },
    };
  },
});

/** The restore operation, an entry on the operator table. */
export const homeRestoreOperationEntries = { backupRestore } as const;

/**
 * Restore the install from a backup `backupList` reports: an operator operation, the
 * implementation of its declaration in `./operator-declarations`, in the backup family's
 * refusals.
 *
 * Restore runs only while nothing uses the store, and decides that from the facts the engine
 * already owns: the server record (`readLiveServerRecord`), the wakers' records
 * (`wakerAbsence`), the install hold, and the live runs and waiting hand starts
 * (`listLiveRuns`, `readHeldStarts`), each a refusal that names what to stop. Records are
 * advisory, so once they all say idle it also checks that no connection has the store open
 * (`isSqliteStoreOpen`), and again just before the swap. It never marks a run.
 *
 * Over HTTP it runs inside the server, whose record and own connection hold the store, so it
 * always refuses there, naming the server or what its store records, and reads through the
 * server's connection without closing it.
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
import { readLiveServerRecord } from '@archon/paths/server-discovery';
import { INSTALL_HOLD_ID } from '@archon/workflows/schemas/hold';
import { z } from 'zod';
import { DatabaseAbsentError, DatabaseAlreadyOpenError } from '../db/adapters/read-only';
import { closeDatabase, getDatabase, getSqliteDbPath } from '../db/connection';
import { listLiveRuns, readHeldStarts, type HeldStartsReader } from '../workflows/live-runs';
import { createWorkflowStore } from '../workflows/store-adapter';
import { isSqliteStoreOpen } from './sqlite-backup';
import { CO_WRITER_GRACE_MS, wakerAbsence, type WakerVerdict } from '../workflows/wake-last-pass';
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
  refuse,
  storeRefusal,
  backupRefusals,
  type HomeBackupManifest,
} from './home-backup';
import type { HomeBackupDeps } from './home-backup-install';
import { operationOver } from './operation';
import { operatorDeclarations } from './operator-declarations';
import type { RunActor } from './run-authorization';

let cachedLog: ReturnType<typeof createLogger> | undefined;
const log = (): ReturnType<typeof createLogger> =>
  (cachedLog ??= createLogger('operations.home-restore'));

const INSTALL = { scope: 'install' } as const;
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

/** The store reads restore makes, through whichever connection is open. */
function storeReader(): HeldStartsReader & {
  deps: { store: ReturnType<typeof createWorkflowStore> };
} {
  return { deps: { store: createWorkflowStore() } };
}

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

/** How long after its last pass a stopped watch or server waker counts as gone, in seconds. */
const GRACE_SECONDS = String(CO_WRITER_GRACE_MS / 1000);

/** The waker refusal's advice for the record that keeps a waker possible. */
function wakerAdvice(verdict: Exclude<WakerVerdict, { absent: true }>): string {
  switch (verdict.record) {
    case 'store':
      return 'The store is PostgreSQL, which another home may wake.';
    case 'job':
      return 'The installed wake job may run: remove the installed wake schedule (on the CLI: `archon workflow wake schedule remove`), and install it again after the restore.';
    case 'once':
      return `A one-shot wake (on the CLI: \`archon workflow wake --once\`) has run and may run again. Once no cron or person runs it, delete ${verdict.path}.`;
    case 'watch':
      return `A wake watcher or the Archon server passed at ${verdict.lastPass}. ${watchAdvice(verdict)}`;
    case 'unreadable':
      return `The waker record ${verdict.path} does not read: inspect it, and delete it once no waker runs.`;
  }
}

/** What to do about a watch/serve record, by why it still keeps a waker possible. */
function watchAdvice({ path, lastPass, reason }: Extract<WakerVerdict, { record: 'watch' }>) {
  const neverExpires = `so the record will not expire. Once no wake watcher or Archon server runs for this home, delete ${path} and run restore again.`;
  switch (reason) {
    case 'recent':
      return `If one still runs, stop it. A stopped waker counts as gone ${GRACE_SECONDS} seconds after its last pass: run restore again from ${new Date(Date.parse(lastPass) + CO_WRITER_GRACE_MS).toISOString()} on.`;
    case 'pid_live':
      return `Its process on this host may still run: stop it, then run restore again. If no wake watcher or Archon server runs for this home, another process now has its pid: delete ${path} and run restore again.`;
    case 'other_host':
      return `Its record names another host, where restore cannot tell whether it still runs, ${neverExpires}`;
    case 'no_host':
      return `An older Archon wrote its record without a host, so restore cannot tell whether it still runs, ${neverExpires}`;
  }
}

/** The refusal for a server or a waker that may hold the store, read from their records. */
async function processRefusal(now: Date) {
  const server = readLiveServerRecord();
  if (server !== null)
    return refuse({
      code: 'server_running',
      pid: server.pid,
      port: server.port,
      message: `The Archon server runs for this home (pid ${String(server.pid)}, port ${String(server.port)}) and holds its store. Stop it, wait ${GRACE_SECONDS} seconds for its waker to count as gone, then run restore again.`,
    });
  const verdict = await wakerAbsence(now);
  if (verdict.absent) return undefined;
  return refuse({
    code: 'waker_may_run',
    record: verdict.record,
    ...('path' in verdict ? { path: verdict.path } : {}),
    message: `A waker may still open the store, so restore cannot replace it. ${wakerAdvice(verdict)}`,
  });
}

/** The refusal for runs the store records as live or waiting on a hold. Restore never marks one. */
async function runsRefusal(reader: HeldStartsReader) {
  const { live } = await listLiveRuns(reader);
  const { heldStarts } = await readHeldStarts(reader, undefined);
  const runs = [
    ...live.map(runId => ({ runId, state: 'live' as const })),
    ...heldStarts.flatMap(start =>
      start.kind === 'run' ? [{ runId: start.runId, state: 'waiting' as const }] : []
    ),
  ];
  if (runs.length === 0) return undefined;
  return refuse({
    code: 'runs_live',
    runs,
    message: `The store records runs as live or waiting on a hold: ${runs.map(run => `${run.runId} (${run.state})`).join(', ')}. Wait for them to end. If a run's process is gone, settle it with runAbandon (on the CLI: \`archon workflow abandon --run <id>\`); restore never marks a run.`,
  });
}

/** The install hold, when set. */
async function installHold(reader: ReturnType<typeof storeReader>) {
  const { holds } = await reader.deps.store.listHolds();
  return holds.find(hold => hold.id === INSTALL_HOLD_ID);
}

function installHeld({ setBy, setAt }: { setBy: string; setAt: string }) {
  return refuse({
    code: 'install_held',
    setBy,
    setAt,
    message: `The install hold is set (by ${setBy} at ${setAt}): an Archon update, a restore or an operator holds the install, and restore cannot tell whether that process still runs. If none does, withdraw it with holdWithdraw and install: true (on the CLI: \`archon hold withdraw --install\`) and run restore again.`,
  });
}

/** The refusal for a store that exists but does not open, so restore cannot read its runs. */
function storeUnreadable(error: unknown) {
  const reason = error instanceof Error ? error.message : String(error);
  return refuse({
    code: 'store_unreadable',
    reason,
    message: `The store at ${getSqliteDbPath()} does not open, so restore cannot read its runs: ${reason}. Once you have confirmed no Archon process uses this home, move archon.db, archon.db-wal and archon.db-shm aside yourself, then run restore again.`,
  });
}

/**
 * The refusal while a connection has the store open, in this process or another, that no record
 * names: a server whose discovery record did not write, a command. It is checked once every
 * record says idle, so a refusal names what the records know first, and again just before the
 * swap. The probe changes neither the store nor its WAL; see `isSqliteStoreOpen`.
 */
async function storeInUseRefusal() {
  const path = getSqliteDbPath();
  let open: boolean;
  try {
    open = await isSqliteStoreOpen(path);
  } catch (error) {
    return storeUnreadable(error);
  }
  if (!open) return undefined;
  return refuse({
    code: 'store_in_use',
    message: `A process has the store at ${path} open, and no server, waker or run record names it. Stop every Archon process that uses this home: the server (on the CLI: \`archon serve\`), a wake watcher, a running workflow or command. Then run restore again.`,
  });
}

/**
 * Read the current store's install hold and its live and waiting runs, and refuse while either
 * says the install is in use. When this process already has the store open (a server serving
 * the call), the reads go through that connection, which stays open. Otherwise the store is
 * opened read-only, which writes nothing, and closed again. `absent` when the home has no store,
 * so there is nothing to hold.
 */
async function currentStoreRefusal() {
  let opened = true;
  try {
    await getDatabase({ readOnly: true }).query('SELECT 1');
  } catch (error) {
    if (error instanceof DatabaseAlreadyOpenError) opened = false;
    else {
      await closeDatabase();
      if (error instanceof DatabaseAbsentError) return { absent: true as const };
      return storeUnreadable(error);
    }
  }
  try {
    const reader = storeReader();
    const hold = await installHold(reader);
    if (hold !== undefined) return installHeld(hold);
    return (await runsRefusal(reader)) ?? { absent: false as const };
  } finally {
    if (opened) await closeDatabase();
  }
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

/** Who a hold restore sets names as its setter. */
function holder(actor: RunActor): string {
  if (actor.kind === 'user') return actor.userId;
  if (actor.kind === 'operator') return actor.declared ?? 'operator';
  return 'operator';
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
  const processRefused = await processRefusal(deps.install.now());
  if (processRefused) return processRefused;
  const current = await currentStoreRefusal();
  if ('ok' in current) return current;
  // Last: what the records name is the better refusal, and inside a server its own connection
  // holds the store, so this refuses there.
  const inUse = await storeInUseRefusal();
  if (inUse) return inUse;
  return { ok: true as const, manifest: restorable.manifest, hasStore: !current.absent };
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
 * Claim the store for the swap. With a store, set the install hold, the engine's word that this
 * process owns the install, and check again that nothing started while the backup was staged.
 * Then, with this process's connection closed, check that no connection has the store open. On a
 * refusal `work` is removed and the hold withdrawn, only when this restore set it: a hold someone
 * else set stays theirs. Otherwise the hold stays in the store the swap replaces, which nothing
 * opens again. The connection is closed either way.
 */
async function claimStore(deps: HomeBackupDeps, actor: RunActor, work: string, hasStore: boolean) {
  /** The set id of the hold this restore set, null when it set none. */
  let setId: string | null = null;
  let refused;
  if (hasStore) {
    const reader = storeReader();
    const set = await reader.deps.store.setHold({
      target: INSTALL,
      setBy: holder(actor),
      reason: 'archon home restore',
    });
    // An already set hold comes back with its own setter's set id, which is not ours to withdraw.
    setId = set.alreadySet ? null : set.hold.setId;
    refused = set.alreadySet
      ? installHeld(set.hold)
      : ((await processRefusal(deps.install.now())) ?? (await runsRefusal(reader)));
    await closeDatabase();
  }
  refused ??= await storeInUseRefusal();
  if (refused && setId !== null) {
    await storeReader().deps.store.withdrawHold(INSTALL, { setId });
    await closeDatabase();
  }
  if (refused) await discard(work);
  return refused;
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
  run: async (deps, input, actor) => {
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
    const claimRefused = await claimStore(deps, actor, work, checked.hasStore);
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

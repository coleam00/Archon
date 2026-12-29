/**
 * Back up the install, and list the backups in a directory: two operator operations, each the
 * implementation of its declaration in `./operator-declarations`. Restoring one is the third,
 * in `./home-restore`, which shares this family's refusals and manifest reader; compacting the
 * store is the fourth, in `./home-compact`.
 *
 * A backup is one directory, `<to>/archon-backup-<stamp>/`, holding `archon.db` (a consistent
 * copy, checked with `quick_check`), `files/` (the operator-owned files of the home, as
 * `@archon/paths/home-backup` classifies them) and `manifest.json` (what it holds, by name and
 * size, never by content). It is built in `<to>/.archon-backup-<stamp>.partial/` and renamed
 * into place only once the copy checked and every file is written, so a directory listed as a
 * backup is a complete one.
 */
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { getArchonHome, isPathInside, type ArchonStoreKind } from '@archon/paths';
import { archonHomeIdentity } from '@archon/paths/home-identity';
import { readStoreId } from '@archon/paths/server-discovery';
import {
  envFileBackupSources,
  classifyHomeEntry,
  homeBackupSources,
  type HomeBackupSource,
  type HomeFileSource,
} from '@archon/paths/home-backup';
import { z } from 'zod';
import { getSqliteDbPath } from '../db/connection';
import type { HomeBackupDeps } from './home-backup-install';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema, notPermittedRefusals } from './run-authorization';
import { backupSqlite } from './sqlite-backup';
import { oldSourcesNotices, oldSourcesUses } from '../workflows/old-event-sources';

export const BACKUP_PREFIX = 'archon-backup-';
export const DATABASE_FILE = 'archon.db';
const MANIFEST_FILE = 'manifest.json';
export const FILES_DIR = 'files';
/** Owner-only, for the backup directory and every secret file in it. */
export const OWNER_ONLY_DIR = 0o700;
export const OWNER_ONLY_FILE = 0o600;

// A relative path would resolve against the working directory of whichever process serves
// the call: the server's, over HTTP.
export const absolutePath = z
  .string()
  .min(1)
  .refine(path => isAbsolute(path), { message: 'must be an absolute path' });

export const homeBackupRefusalSchema = z.discriminatedUnion('code', [
  /** Only the operator or an admin may: a backup copies the install's secrets. */
  notPermittedRefusalSchema,
  z.object({
    code: z.literal('store_not_copyable'),
    message: z.string(),
    store: z.enum(['postgresql', 'files']),
  }),
  z.object({ code: z.literal('store_absent'), message: z.string() }),
  z.object({ code: z.literal('destination_inside_home'), message: z.string() }),
  z.object({ code: z.literal('destination_missing'), message: z.string() }),
  z.object({ code: z.literal('copy_failed'), message: z.string(), verdict: z.string().optional() }),
  z.object({ code: z.literal('backup_missing'), message: z.string() }),
  z.object({ code: z.literal('backup_unreadable'), message: z.string(), reason: z.string() }),
  z.object({
    code: z.literal('backup_incomplete'),
    message: z.string(),
    missing: z.array(z.string()),
  }),
  z.object({
    code: z.literal('server_running'),
    message: z.string(),
    pid: z.number(),
    port: z.number(),
  }),
  z.object({
    code: z.literal('waker_may_run'),
    message: z.string(),
    record: z.enum(['store', 'job', 'once', 'watch', 'unreadable']),
    path: z.string().optional(),
  }),
  z.object({
    code: z.literal('install_held'),
    message: z.string(),
    setBy: z.string(),
    setAt: z.string(),
  }),
  z.object({
    code: z.literal('runs_live'),
    message: z.string(),
    runs: z.array(z.object({ runId: z.string(), state: z.enum(['live', 'waiting']) })),
  }),
  z.object({ code: z.literal('store_in_use'), message: z.string() }),
  z.object({ code: z.literal('store_unreadable'), message: z.string(), reason: z.string() }),
  z.object({
    code: z.literal('store_not_compactable'),
    message: z.string(),
    store: z.enum(['postgresql', 'files']),
  }),
  z.object({
    code: z.literal('disk_insufficient'),
    message: z.string(),
    freeBytes: z.number(),
    neededBytes: z.number(),
  }),
  inputInvalidRefusalSchema,
]);
export type BackupRefusal = z.infer<typeof homeBackupRefusalSchema>;

export const backupRefusals = refusalSet({
  name: 'BackupRefusal',
  schema: homeBackupRefusalSchema,
  byCode: {
    ...notPermittedRefusals,
    store_not_copyable: {
      kind: 'conflict',
      meaning:
        "The install's store is PostgreSQL or the file store, which Archon cannot copy or replace consistently. store says which; back up PostgreSQL with its own tools.",
    },
    store_absent: {
      kind: 'conflict',
      meaning: 'The install has no database yet, so there is nothing to back up or compact.',
    },
    copy_failed: {
      kind: 'failed',
      meaning:
        'The database copy failed or did not pass its check, so it was discarded. A restore changed nothing in the home. verdict is what the check reported, when it ran.',
    },
    destination_inside_home: {
      kind: 'invalid',
      meaning:
        'The destination is inside the Archon home, where deleting the home would delete the backup too, or inside something the backup copies. Choose a directory outside the home; insideHome allows only the first.',
    },
    destination_missing: {
      kind: 'unknown',
      meaning: 'The directory to list does not exist.',
    },
    backup_missing: {
      kind: 'unknown',
      meaning: 'There is no directory at the backup path.',
    },
    backup_unreadable: {
      kind: 'invalid',
      meaning: 'The directory is not a backup, or its manifest cannot be read. reason says which.',
    },
    backup_incomplete: {
      kind: 'conflict',
      meaning:
        'Parts of the backup are missing or differ from its manifest, so nothing was restored. missing lists them.',
    },
    server_running: {
      kind: 'conflict',
      meaning:
        'The Archon server runs for this home and holds its store. Stop it, then try again after the wait the message gives.',
    },
    waker_may_run: {
      kind: 'conflict',
      meaning:
        'A waker may still open the store. record says what shows it, and the message says how to rule it out.',
    },
    install_held: {
      kind: 'conflict',
      meaning:
        'The install hold is set, and whether the process that set it still runs cannot be told. If none does, withdraw the hold and try again.',
    },
    runs_live: {
      kind: 'conflict',
      meaning:
        'The store records runs as live or waiting on a hold, and runs lists them. Wait for them to end, or abandon a run whose process is gone.',
    },
    store_in_use: {
      kind: 'conflict',
      meaning:
        'A process that no record names has the store open. Stop every Archon process that uses this home, then try again.',
    },
    store_unreadable: {
      kind: 'conflict',
      meaning:
        'The current store cannot be opened, so whether it records live runs is not known. reason gives the error, and the message says how to go on.',
    },
    store_not_compactable: {
      kind: 'conflict',
      meaning:
        "The install's store is PostgreSQL or the file store, which Archon does not compact. store says which.",
    },
    disk_insufficient: {
      kind: 'conflict',
      meaning:
        "The home's volume has less free space (freeBytes) than the rewrite needs (neededBytes). Free some space, then try again.",
    },
  },
});

export const { refuse } = backupRefusals;
const operation = operationOver<HomeBackupDeps>();

/**
 * One item a backup wrote under `files/`: a file with its size, or a directory. A backup holds
 * no links, so every item is inside the backup itself. `path` is relative to `files/`. `mode`
 * holds the permission bits the item had in the home, which a restore gives it back; a backup
 * written before it was recorded has none.
 */
const payloadItemSchema = z.looseObject({
  path: z.string(),
  type: z.enum(['file', 'dir']),
  bytes: z.number(),
  mode: z.number().optional(),
});
type PayloadItem = z.infer<typeof payloadItemSchema>;

const storedFileSchema = z.looseObject({
  name: z.string(),
  stored: z.string(),
  kind: z.enum(['file', 'dir']),
  bytes: z.number(),
  secret: z.boolean(),
  /** Where a file from outside the home came from. */
  originalPath: z.string().optional(),
  /** Every item written for this entry: the inventory `backupList` checks a backup against. */
  items: z.array(payloadItemSchema),
});

const notHeldSchema = z.looseObject({ name: z.string(), path: z.string(), reason: z.string() });

/**
 * What a backup holds, read by `backupList` and by a restore. Loose throughout, so a later
 * version may add keys and this one still reads its backups.
 */
export const homeBackupManifestSchema = z.looseObject({
  schemaVersion: z.literal(1),
  takenAt: z.string(),
  /**
   * The schedule that took this backup; only that schedule's retention may remove it. Absent
   * from a backup taken by hand or by `archon update`.
   */
  schedule: z.string().optional(),
  /** `storeId`: the home's store id (`store-id`), when it had one. */
  install: z.looseObject({ home: z.string(), storeId: z.string().optional() }),
  engine: z.looseObject({ version: z.string() }),
  database: z.looseObject({
    file: z.literal(DATABASE_FILE),
    bytes: z.number(),
    quickCheck: z.literal('ok'),
  }),
  files: z.array(storedFileSchema),
  /** Entries of the home the backup leaves out, and why. */
  skipped: z.array(z.looseObject({ name: z.string(), reason: z.string() })),
  /** Entries of the home the backup does not know, named rather than skipped silently. */
  unclassified: z.array(z.string()),
  /** Files the install names that the backup could not copy, by path, and why. */
  notHeld: z.array(notHeldSchema),
});
export type HomeBackupManifest = z.infer<typeof homeBackupManifestSchema>;

const fileSummarySchema = z.object({ name: z.string(), secret: z.boolean(), bytes: z.number() });

export const backupHomeInputSchema = z.strictObject({
  to: absolutePath,
  insideHome: z
    .literal(true)
    .optional()
    .describe('Allow a destination inside the home, which deleting the home would delete too'),
});
type BackupHomeInput = z.infer<typeof backupHomeInputSchema>;

export const backupHomeResultSchema = z.object({
  path: z.string(),
  takenAt: z.string(),
  database: z.object({ quickCheck: z.literal('ok'), bytes: z.number() }),
  files: z.array(fileSummarySchema),
  unclassified: z.array(z.string()),
  /** Files the install names that the backup could not copy: the backup is not complete. */
  notHeld: z.array(z.object({ name: z.string(), path: z.string(), reason: z.string() })),
});
export type BackupHomeResult = z.infer<typeof backupHomeResultSchema>;

/**
 * Copy `src` to `stored` under `filesDir`, and return every item written. The backup holds no
 * links: a link to a file is copied as the file, so the backup holds it independently of where
 * the link pointed. A link to a directory is followed only for a top-level entry (`follow`),
 * the same path the destination check resolves; inside a copied directory it is left out, as is
 * a link to nothing, so the copy never walks into a tree that check did not see.
 */
async function copyTree(
  src: string,
  filesDir: string,
  stored: string,
  follow: boolean,
  secret: boolean
): Promise<PayloadItem[]> {
  const dest = join(filesDir, stored);
  const linked = (await lstat(src)).isSymbolicLink();
  const target = linked && !follow ? await stat(src).catch(() => undefined) : await stat(src);
  if (target === undefined || (linked && !follow && target.isDirectory())) return [];
  if (target.isDirectory()) {
    await mkdir(dest, { mode: OWNER_ONLY_DIR });
    const children = (await readdir(src)).sort();
    const items: PayloadItem[] = [
      { path: stored, type: 'dir', bytes: 0, mode: permissions(target) },
    ];
    for (const child of children)
      items.push(
        ...(await copyTree(join(src, child), filesDir, join(stored, child), false, secret))
      );
    return items;
  }
  await copyFile(src, dest);
  if (secret && process.platform !== 'win32') await chmod(dest, OWNER_ONLY_FILE);
  return [{ path: stored, type: 'file', bytes: target.size, mode: permissions(target) }];
}

/** The permission bits of `entry`, as a manifest item records them. */
const permissions = (entry: { mode: number }): number => entry.mode & 0o777;

/** Copy one source into the backup's `files/`, and record it for the manifest. */
async function copySource(
  source: HomeBackupSource,
  filesDir: string
): Promise<HomeBackupManifest['files'][number]> {
  const { name, stored, kind, secret, originalPath } = source;
  await mkdir(dirname(join(filesDir, stored)), { recursive: true, mode: OWNER_ONLY_DIR });
  let items: PayloadItem[];
  if ('contents' in source) {
    await writeFile(join(filesDir, stored), source.contents, { mode: OWNER_ONLY_FILE });
    items = [
      {
        path: stored,
        type: 'file',
        bytes: Buffer.byteLength(source.contents),
        mode: OWNER_ONLY_FILE,
      },
    ];
  } else items = await copyTree(source.path, filesDir, stored, true, secret);
  const bytes = items.reduce((total, item) => total + item.bytes, 0);
  return { name, stored, kind, bytes, secret, ...(originalPath ? { originalPath } : {}), items };
}

export async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false
  );
}

/** The refusal for a store a backup cannot copy or a restore replace, or undefined for SQLite. */
export function storeRefusal(store: ArchonStoreKind) {
  if (store === 'postgresql')
    return refuse({
      code: 'store_not_copyable',
      store,
      message:
        "The install uses PostgreSQL, and Archon does not own that server's dumps: take one with pg_dump and restore it with pg_restore, or use your provider.",
    });
  if (store === 'files')
    return refuse({
      code: 'store_not_copyable',
      store,
      message:
        'The install uses the file store, which cannot be copied or replaced consistently while runs write to it.',
    });
  return undefined;
}

/** The refusal for a destination inside the home or inside an entry the backup copies. */
function destinationRefusal(
  home: string,
  input: Pick<BackupHomeInput, 'to' | 'insideHome'>,
  sources: readonly HomeFileSource[]
) {
  // Real paths, so a link into the home is inside it too.
  const to = archonHomeIdentity(input.to);
  if (
    input.insideHome !== true &&
    isPathInside(archonHomeIdentity(home), to, { includeRoot: true })
  )
    return refuse({
      code: 'destination_inside_home',
      message: `${input.to} is inside the Archon home ${home}, so deleting the home would delete the backup too. Choose a directory outside it, or pass insideHome to mean it.`,
    });
  // Even where the home is meant, a backup cannot go inside an entry it copies.
  const copiedInto = sources.find(source =>
    isPathInside(archonHomeIdentity(source.path), to, { includeRoot: true })
  );
  if (copiedInto !== undefined)
    return refuse({
      code: 'destination_inside_home',
      message: `${input.to} is inside ${copiedInto.name}, which the backup copies, so it would copy itself. Choose a directory outside the home, or one such as ${join(home, 'backups')} with insideHome.`,
    });
  return undefined;
}

/**
 * Why a backup of a `store` install into `input.to` is refused before anything is written, or
 * undefined. The backup operation decides by it, and so does installing the backup schedule.
 */
export function backupTargetRefusal(
  store: ArchonStoreKind,
  input: Pick<BackupHomeInput, 'to' | 'insideHome'>
) {
  const home = getArchonHome();
  return storeRefusal(store) ?? destinationRefusal(home, input, homeBackupSources(home));
}

/** Copy the database into `partial` and check the copy; a refusal when either fails. */
export async function copyDatabase(database: string, partial: string) {
  let verdict: string;
  try {
    verdict = await backupSqlite(database, join(partial, DATABASE_FILE));
  } catch (error) {
    return refuse({
      code: 'copy_failed',
      message: `The database copy failed: ${(error as Error).message}`,
    });
  }
  if (verdict !== 'ok')
    return refuse({
      code: 'copy_failed',
      verdict,
      message: `quick_check on the database copy reported: ${verdict}`,
    });
  // The database holds the install's stored credentials, encrypted with its credential key.
  if (process.platform !== 'win32') await chmod(join(partial, DATABASE_FILE), OWNER_ONLY_FILE);
  return undefined;
}

/** Copy the home entries and the files the install names into `filesDir`. */
async function copyFiles(
  home: string,
  sources: readonly HomeFileSource[],
  filesDir: string
): Promise<Pick<HomeBackupManifest, 'files' | 'notHeld'>> {
  const files: HomeBackupManifest['files'] = [];
  // A home entry is optional; a file the install's environment names must be copied.
  for (const source of sources)
    if (await exists(source.path)) files.push(await copySource(source, filesDir));
  const envFiles = envFileBackupSources(home);
  for (const source of envFiles) {
    try {
      files.push(await copySource(source, filesDir));
    } catch (error) {
      // The value may be a key pasted into the wrong variable, so only its env key and the
      // errno code are named.
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
      throw new Error(`Failed to copy the file ${source.name} names (${code}).`);
    }
  }
  // An install that has not moved its old sources file yet: nothing in it runs, and a restore
  // would not bring it back, so the backup says how to move it.
  const notHeld = oldSourcesNotices(await oldSourcesUses()).map(({ file, reason, fix }) => ({
    name: 'old-event-sources',
    path: file,
    reason: `${reason}. Move it: ${fix}`,
  }));
  return { files, notHeld };
}

/** The home entries a backup skips, and those it neither holds nor knows. */
function uncopiedEntries(
  present: readonly string[],
  files: HomeBackupManifest['files']
): Pick<HomeBackupManifest, 'skipped' | 'unclassified'> {
  const skipped = present.flatMap(entry => {
    const classified = classifyHomeEntry(entry);
    return classified.backup === 'skip' ? [{ name: entry, reason: classified.reason }] : [];
  });
  // A top-level file the environment names, such as `event-sources.json`, is held.
  const heldByEnv = new Set(files.map(file => file.stored));
  const unclassified = present.filter(
    entry => classifyHomeEntry(entry).backup === 'unclassified' && !heldByEnv.has(entry)
  );
  return { skipped, unclassified };
}

/**
 * Back up the install's database and operator-owned files into a new directory under
 * `input.to`: what the backup operation does once the caller may. `schedule`, when given, is
 * recorded in the manifest, and only that schedule's retention (`pruneScheduledBackups`) may
 * remove the backup. It is not part of the operation's input, so a backup taken by hand, over
 * HTTP or from a data file can never be marked as a schedule's; the schedule's job passes it.
 */
export async function takeBackup(deps: HomeBackupDeps, input: BackupHomeInput, schedule?: string) {
  // Every refusal but a failed copy is decided before anything is written.
  const targetRefused = backupTargetRefusal(await deps.install.storeKind(), input);
  if (targetRefused) return targetRefused;
  const database = getSqliteDbPath();
  if (!(await exists(database)))
    return refuse({
      code: 'store_absent',
      message: `There is no database at ${database} yet, so there is nothing to back up.`,
    });
  const home = getArchonHome();
  const sources = homeBackupSources(home);

  const takenAt = deps.install.now().toISOString();
  const name = `${BACKUP_PREFIX}${takenAt.replace(/[:.]/g, '-')}`;
  const partial = join(input.to, `.${name}.partial`);
  const final = join(input.to, name);
  await mkdir(input.to, { recursive: true, mode: OWNER_ONLY_DIR });
  await mkdir(partial, { mode: OWNER_ONLY_DIR });
  try {
    const copyRefused = await copyDatabase(database, partial);
    if (copyRefused) return copyRefused;
    const present = (await readdir(home)).sort();
    const { files, notHeld } = await copyFiles(home, sources, join(partial, FILES_DIR));
    const { skipped, unclassified } = uncopiedEntries(present, files);
    const databaseBytes = (await stat(join(partial, DATABASE_FILE))).size;
    const storeId = readStoreId(home);
    const manifest: HomeBackupManifest = {
      schemaVersion: 1,
      takenAt,
      ...(schedule === undefined ? {} : { schedule }),
      install: { home: archonHomeIdentity(home), ...(storeId === null ? {} : { storeId }) },
      engine: { version: deps.install.engineVersion },
      database: { file: DATABASE_FILE, bytes: databaseBytes, quickCheck: 'ok' },
      files,
      skipped,
      unclassified,
      notHeld,
    };
    await writeFile(join(partial, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, {
      mode: OWNER_ONLY_FILE,
    });
    await rename(partial, final);
    return {
      ok: true as const,
      result: {
        path: final,
        takenAt,
        database: { quickCheck: 'ok' as const, bytes: databaseBytes },
        files: files.map(({ name: fileName, secret, bytes }) => ({
          name: fileName,
          secret,
          bytes,
        })),
        unclassified,
        notHeld,
      },
    };
  } finally {
    // Gone once renamed; a failed or unchecked copy leaves nothing that could pass for a backup.
    await rm(partial, { recursive: true, force: true });
  }
}

/** Back up the install's database and operator-owned files into a new directory under `to`. */
const backupCreate = operation(operatorDeclarations.backupCreate, {
  input: backupHomeInputSchema,
  result: backupHomeResultSchema,
  refusals: {
    set: backupRefusals,
    codes: ['store_not_copyable', 'store_absent', 'destination_inside_home', 'copy_failed'],
  },
  run: async (deps, input) => takeBackup(deps, input),
});

export const listBackupsInputSchema = z.strictObject({ from: absolutePath });

const listedFileSchema = fileSummarySchema.extend({
  /** Whether every item the manifest lists for this file is in the backup. */
  present: z.boolean(),
});

export const listBackupsResultSchema = z.object({
  /** Every backup in the directory whose manifest reads, oldest first. */
  backups: z.array(
    z.object({
      name: z.string(),
      path: z.string(),
      takenAt: z.string(),
      /** The schedule that took the backup, which alone may remove it; absent when none did. */
      schedule: z.string().optional(),
      install: z.object({ home: z.string(), storeId: z.string().optional() }),
      engineVersion: z.string(),
      database: z.object({ quickCheck: z.literal('ok'), bytes: z.number(), present: z.boolean() }),
      files: z.array(listedFileSchema),
      unclassified: z.array(z.string()),
      notHeld: z.array(z.object({ name: z.string(), path: z.string(), reason: z.string() })),
    })
  ),
  /** Directories that look like a backup whose manifest does not read, and why. */
  unreadable: z.array(z.object({ name: z.string(), reason: z.string() })),
});
export type ListBackupsResult = z.infer<typeof listBackupsResultSchema>;

type Listed =
  | { backup: ListBackupsResult['backups'][number] }
  | { unreadable: ListBackupsResult['unreadable'][number] };

/**
 * What the backup at `path` holds, from its manifest, with whether the database and each item
 * the manifest lists is there as the manifest records it (its type, and a file's size): the one
 * reader `backupList` and a restore share.
 */
export type BackupRead =
  | { kind: 'missing' }
  | { kind: 'unreadable'; reason: string }
  | {
      kind: 'read';
      manifest: HomeBackupManifest;
      databasePresent: boolean;
      /** Per manifest file, in its order: whether every item written for it is there whole. */
      filesPresent: boolean[];
    };

export async function readBackupAt(path: string): Promise<BackupRead> {
  if (
    !(await stat(path).then(
      entry => entry.isDirectory(),
      () => false
    ))
  )
    return { kind: 'missing' };
  let parsed: ReturnType<typeof homeBackupManifestSchema.safeParse>;
  try {
    parsed = homeBackupManifestSchema.safeParse(
      JSON.parse(await readFile(join(path, MANIFEST_FILE), 'utf8'))
    );
  } catch (error) {
    return {
      kind: 'unreadable',
      reason: `its ${MANIFEST_FILE} does not read: ${(error as Error).message}`,
    };
  }
  if (!parsed.success)
    return { kind: 'unreadable', reason: `its ${MANIFEST_FILE} is not a backup manifest` };
  const manifest = parsed.data;
  const whole = async (relative: string, item: Pick<PayloadItem, 'type' | 'bytes'>) => {
    const entry = await lstat(join(path, relative)).catch(() => undefined);
    if (item.type === 'dir') return entry?.isDirectory() === true;
    return entry?.isFile() === true && entry.size === item.bytes;
  };
  const allWhole = async (items: readonly PayloadItem[]) =>
    (await Promise.all(items.map(item => whole(join(FILES_DIR, item.path), item)))).every(Boolean);
  return {
    kind: 'read',
    manifest,
    databasePresent: await whole(DATABASE_FILE, { type: 'file', bytes: manifest.database.bytes }),
    filesPresent: await Promise.all(manifest.files.map(file => allWhole(file.items))),
  };
}

/** What the directory `name` in `from` is, when it looks like a backup. */
async function readBackup(from: string, name: string): Promise<Listed | undefined> {
  if (name.startsWith(`.${BACKUP_PREFIX}`) && name.endsWith('.partial'))
    return { unreadable: { name, reason: 'an unfinished backup: its copy failed or was cut off' } };
  if (!name.startsWith(BACKUP_PREFIX)) return undefined;
  const path = join(from, name);
  const read = await readBackupAt(path);
  if (read.kind === 'missing') return undefined;
  if (read.kind === 'unreadable') return { unreadable: { name, reason: read.reason } };
  const { manifest, databasePresent, filesPresent } = read;
  return {
    backup: {
      name,
      path,
      takenAt: manifest.takenAt,
      ...(manifest.schedule === undefined ? {} : { schedule: manifest.schedule }),
      install: {
        home: manifest.install.home,
        ...(manifest.install.storeId === undefined ? {} : { storeId: manifest.install.storeId }),
      },
      engineVersion: manifest.engine.version,
      database: {
        quickCheck: manifest.database.quickCheck,
        bytes: manifest.database.bytes,
        present: databasePresent,
      },
      files: manifest.files.map((file, index) => ({
        name: file.name,
        secret: file.secret,
        bytes: file.bytes,
        present: filesPresent[index] === true,
      })),
      unclassified: manifest.unclassified,
      notHeld: manifest.notHeld,
    },
  };
}

/**
 * The backups in `from`, oldest first, and the directories that look like one but do not read.
 * Only real directories are read: a link is never a backup. Throws when `from` cannot be read.
 */
async function readBackups(from: string): Promise<ListBackupsResult> {
  const children = await readdir(from, { withFileTypes: true });
  const listed = await Promise.all(
    children.filter(child => child.isDirectory()).map(child => readBackup(from, child.name))
  );
  const backups = listed.flatMap(entry => (entry && 'backup' in entry ? [entry.backup] : []));
  const unreadable = listed.flatMap(entry =>
    entry && 'unreadable' in entry ? [entry.unreadable] : []
  );
  backups.sort((a, b) => a.takenAt.localeCompare(b.takenAt));
  unreadable.sort((a, b) => a.name.localeCompare(b.name));
  return { backups, unreadable };
}

/** List the backups in a directory, from their manifests. */
const backupList = operation(operatorDeclarations.backupList, {
  input: listBackupsInputSchema,
  result: listBackupsResultSchema,
  refusals: { set: backupRefusals, codes: ['destination_missing'] },
  run: async (_deps, { from }) => {
    try {
      return { ok: true, result: await readBackups(from) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return refuse({ code: 'destination_missing', message: `There is no directory at ${from}.` });
    }
  },
});

/** What one retention pass removed, by backup name, and what it could not remove, and why. */
export interface PruneResult {
  removed: string[];
  failed: { name: string; reason: string }[];
}

/**
 * Retention for one schedule: keep the `keep` newest backups in `from` that `schedule` took of
 * the home whose store id is `storeId`, counting `written`, the backup this pass just took and
 * checked, as one of them, and remove the rest. Run only after a backup checked.
 *
 * Only a backup whose manifest names both is a candidate: a backup taken by hand, by another
 * schedule or of another home, a manifest that does not read, an unfinished copy and a link are
 * never touched. The store id matters because the schedule's definition lives outside the home:
 * a home lost and recreated empty at the same path keeps the same schedule id, and without the
 * store id its first runs would remove every backup of the home it lost. `written` is kept
 * whatever its `takenAt`, so a clock set back can never remove the backup just taken.
 */
export async function pruneScheduledBackups(options: {
  from: string;
  schedule: string;
  storeId: string;
  keep: number;
  written: string;
}): Promise<PruneResult> {
  const { from, schedule, storeId, keep, written } = options;
  const candidates = (await readBackups(from)).backups.filter(
    backup =>
      backup.schedule === schedule && backup.install.storeId === storeId && backup.path !== written
  );
  // Oldest first, so the ones past the newest `keep - 1` lead the list.
  const doomed = candidates.slice(0, Math.max(0, candidates.length - (keep - 1)));
  const result: PruneResult = { removed: [], failed: [] };
  for (const backup of doomed) {
    try {
      await rm(backup.path, { recursive: true });
      result.removed.push(backup.name);
    } catch (error) {
      const reason = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
      result.failed.push({ name: backup.name, reason });
    }
  }
  return result;
}

/** The backup operations; each is an entry on the operator table. */
export const homeBackupOperationEntries = { backupCreate, backupList } as const;

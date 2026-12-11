/**
 * Back up the install, and list the backups in a directory: two operator operations, each the
 * implementation of its declaration in `./operator-declarations`.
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
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { getArchonHome, isPathInside, type ArchonStoreKind } from '@archon/paths';
import { archonHomeIdentity } from '@archon/paths/home-identity';
import {
  envFileBackupSources,
  classifyHomeEntry,
  homeBackupSources,
  type HomeBackupSource,
} from '@archon/paths/home-backup';
import { z } from 'zod';
import { loadOpenedStoreKind } from '../config/store-selection';
import { getSqliteDbPath } from '../db/connection';
import type { UserRole } from '../schemas/user';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { authorizeRunAction, type RunActor } from './run-authorization';
import { backupSqlite } from './sqlite-backup';

/** What the backup operations read of the install they run in. */
export interface HomeBackupDeps {
  install: {
    /** The engine version a backup records as having taken it. */
    engineVersion: string;
    storeKind(): Promise<ArchonStoreKind>;
    getUserRole(userId: string): Promise<UserRole | undefined>;
    now(): Date;
  };
}

/** The install as the server and the CLI hand it to the backup operations. */
export function homeBackupInstall(
  engineVersion: string,
  getUserRole: HomeBackupDeps['install']['getUserRole']
): HomeBackupDeps['install'] {
  return { engineVersion, storeKind: loadOpenedStoreKind, getUserRole, now: () => new Date() };
}

const BACKUP_PREFIX = 'archon-backup-';
const DATABASE_FILE = 'archon.db';
const MANIFEST_FILE = 'manifest.json';
const FILES_DIR = 'files';
/** Owner-only, for the backup directory and every secret file in it. */
const OWNER_ONLY_DIR = 0o700;
const OWNER_ONLY_FILE = 0o600;

// A relative path would resolve against the working directory of whichever process serves
// the call: the server's, over HTTP.
const absolutePath = z
  .string()
  .min(1)
  .refine(path => isAbsolute(path), { message: 'must be an absolute path' });

export const homeBackupRefusalSchema = z.discriminatedUnion('code', [
  /** Only the operator or an admin may: a backup copies the install's secrets. */
  z.object({ code: z.literal('not_permitted'), message: z.string() }),
  /** The store is not one this operation can copy consistently; nothing was written. */
  z.object({
    code: z.literal('store_not_copyable'),
    message: z.string(),
    store: z.enum(['postgresql', 'files']),
  }),
  /** The SQLite store has not been created yet, so there is nothing to back up. */
  z.object({ code: z.literal('store_absent'), message: z.string() }),
  /** The destination is inside the home, and the caller did not say so on purpose. */
  z.object({ code: z.literal('destination_inside_home'), message: z.string() }),
  /** The directory to list does not exist. */
  z.object({ code: z.literal('destination_missing'), message: z.string() }),
  /** The database copy failed or did not check; nothing was kept. */
  z.object({ code: z.literal('copy_failed'), message: z.string(), verdict: z.string().optional() }),
  inputInvalidRefusalSchema,
]);
export type HomeBackupRefusal = z.infer<typeof homeBackupRefusalSchema>;

export const homeBackupRefusals = refusalSet({
  name: 'HomeBackupRefusal',
  schema: homeBackupRefusalSchema,
  kinds: {
    not_permitted: 'forbidden',
    store_not_copyable: 'conflict',
    store_absent: 'conflict',
    copy_failed: 'conflict',
    destination_inside_home: 'invalid',
    destination_missing: 'unknown',
    input_invalid: 'invalid',
  },
  described: {
    forbidden: 'Only the operator or an admin may back up the install or list its backups',
    conflict:
      'The store cannot be copied consistently, does not exist yet, or its copy did not check',
    invalid: 'The destination is not an absolute path, or is inside the home',
    unknown: 'The directory to list does not exist',
  },
});

const { refuse } = homeBackupRefusals;
const operation = operationOver<HomeBackupDeps>();

/** Whether `actor` may back up or list: the operator, or an admin. */
async function permitted(deps: HomeBackupDeps, actor: RunActor): Promise<boolean> {
  const role = actor.kind === 'user' ? await deps.install.getUserRole(actor.userId) : undefined;
  return authorizeRunAction(actor, null, role);
}

function notPermitted() {
  return refuse({
    code: 'not_permitted',
    message: 'Only the operator or an admin may back up the install or list its backups.',
  });
}

/**
 * One item a backup wrote under `files/`: a file with its size, or a directory. A backup holds
 * no links, so every item is inside the backup itself. `path` is relative to `files/`.
 */
const payloadItemSchema = z.looseObject({
  path: z.string(),
  type: z.enum(['file', 'dir']),
  bytes: z.number(),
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
  /** Every item written for this entry: the inventory `listBackups` checks a backup against. */
  items: z.array(payloadItemSchema),
});

/**
 * What a backup holds, read by `listBackups` and by a restore. Loose throughout, so a later
 * version may add keys and this one still reads its backups.
 */
export const homeBackupManifestSchema = z.looseObject({
  schemaVersion: z.literal(1),
  takenAt: z.string(),
  install: z.looseObject({ home: z.string() }),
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
});
export type HomeBackupManifest = z.infer<typeof homeBackupManifestSchema>;

const fileSummarySchema = z.object({ name: z.string(), secret: z.boolean(), bytes: z.number() });

export const backupHomeInputSchema = z.strictObject({
  to: absolutePath,
  /** Allow a destination inside the home, which deleting the home would delete too. */
  'inside-home': z.literal(true).optional(),
});

export const backupHomeResultSchema = z.object({
  path: z.string(),
  takenAt: z.string(),
  database: z.object({ quickCheck: z.literal('ok'), bytes: z.number() }),
  files: z.array(fileSummarySchema),
  unclassified: z.array(z.string()),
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
    const items: PayloadItem[] = [{ path: stored, type: 'dir', bytes: 0 }];
    for (const child of children)
      items.push(
        ...(await copyTree(join(src, child), filesDir, join(stored, child), false, secret))
      );
    return items;
  }
  await copyFile(src, dest);
  if (secret && process.platform !== 'win32') await chmod(dest, OWNER_ONLY_FILE);
  return [{ path: stored, type: 'file', bytes: target.size }];
}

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
    items = [{ path: stored, type: 'file', bytes: Buffer.byteLength(source.contents) }];
  } else items = await copyTree(source.path, filesDir, stored, true, secret);
  const bytes = items.reduce((total, item) => total + item.bytes, 0);
  return { name, stored, kind, bytes, secret, ...(originalPath ? { originalPath } : {}), items };
}

/**
 * Whether `path` is still the item the inventory recorded, held by the backup at `root` itself:
 * an item reached through a link is not.
 */
async function holds(root: string, path: string, item: PayloadItem): Promise<boolean> {
  const real = await realpath(path).catch(() => undefined);
  if (real === undefined || real !== resolve(await realpath(root), relative(root, path)))
    return false;
  const info = await lstat(path);
  return item.type === 'dir' ? info.isDirectory() : info.isFile() && info.size === item.bytes;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false
  );
}

/** Back up the install's database and operator-owned files into a new directory under `to`. */
const backup = operation(operatorDeclarations.backup, {
  input: backupHomeInputSchema,
  result: backupHomeResultSchema,
  refusals: {
    set: homeBackupRefusals,
    codes: [
      'not_permitted',
      'store_not_copyable',
      'store_absent',
      'destination_inside_home',
      'copy_failed',
    ],
  },
  run: async (deps, input, actor) => {
    // Every refusal is decided before anything is written.
    if (!(await permitted(deps, actor))) return notPermitted();
    const store = await deps.install.storeKind();
    if (store === 'postgresql')
      return refuse({
        code: 'store_not_copyable',
        store,
        message:
          "The install uses PostgreSQL, and Archon does not own that server's dumps: take one with pg_dump or your provider.",
      });
    if (store === 'files')
      return refuse({
        code: 'store_not_copyable',
        store,
        message:
          'The install uses the file store, which cannot be copied consistently while runs write to it.',
      });
    const database = getSqliteDbPath();
    if (!(await exists(database)))
      return refuse({
        code: 'store_absent',
        message: `There is no database at ${database} yet, so there is nothing to back up.`,
      });
    const home = getArchonHome();
    // Real paths, so a link into the home is inside it too.
    if (
      input['inside-home'] !== true &&
      isPathInside(archonHomeIdentity(home), archonHomeIdentity(input.to), { includeRoot: true })
    )
      return refuse({
        code: 'destination_inside_home',
        message: `${input.to} is inside the Archon home ${home}, so deleting the home would delete the backup too. Choose a directory outside it, or pass inside-home to mean it.`,
      });

    // Even where the home is meant, a backup cannot go inside an entry it copies.
    const sources = homeBackupSources(home);
    const copiedInto = sources.find(source =>
      isPathInside(archonHomeIdentity(source.path), archonHomeIdentity(input.to), {
        includeRoot: true,
      })
    );
    if (copiedInto !== undefined)
      return refuse({
        code: 'destination_inside_home',
        message: `${input.to} is inside ${copiedInto.name}, which the backup copies, so it would copy itself. Choose a directory outside the home, or one such as ${join(home, 'backups')} with inside-home.`,
      });

    const takenAt = deps.install.now().toISOString();
    const name = `${BACKUP_PREFIX}${takenAt.replace(/[:.]/g, '-')}`;
    const partial = join(input.to, `.${name}.partial`);
    const final = join(input.to, name);
    await mkdir(input.to, { recursive: true, mode: OWNER_ONLY_DIR });
    await mkdir(partial, { mode: OWNER_ONLY_DIR });
    try {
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

      const present = (await readdir(home)).sort();
      const files: HomeBackupManifest['files'] = [];
      const filesDir = join(partial, FILES_DIR);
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
      const skipped = present.flatMap(entry => {
        const classified = classifyHomeEntry(entry);
        return classified.backup === 'skip' ? [{ name: entry, reason: classified.reason }] : [];
      });
      // A top-level file the environment names, such as `event-sources.json`, is held.
      const heldByEnv = new Set(envFiles.map(source => source.stored));
      const unclassified = present.filter(
        entry => classifyHomeEntry(entry).backup === 'unclassified' && !heldByEnv.has(entry)
      );
      const databaseBytes = (await stat(join(partial, DATABASE_FILE))).size;
      const manifest: HomeBackupManifest = {
        schemaVersion: 1,
        takenAt,
        install: { home: archonHomeIdentity(home) },
        engine: { version: deps.install.engineVersion },
        database: { file: DATABASE_FILE, bytes: databaseBytes, quickCheck: 'ok' },
        files,
        skipped,
        unclassified,
      };
      await writeFile(join(partial, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, {
        mode: OWNER_ONLY_FILE,
      });
      await rename(partial, final);
      return {
        ok: true,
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
        },
      };
    } finally {
      // Gone once renamed; a failed or unchecked copy leaves nothing that could pass for a backup.
      await rm(partial, { recursive: true, force: true });
    }
  },
});

export const listBackupsInputSchema = z.strictObject({ from: absolutePath });

export const listBackupsResultSchema = z.object({
  /** Every complete backup in the directory, oldest first. */
  backups: z.array(
    z.object({
      name: z.string(),
      path: z.string(),
      takenAt: z.string(),
      install: z.object({ home: z.string() }),
      engineVersion: z.string(),
      database: z.object({ quickCheck: z.literal('ok'), bytes: z.number() }),
      files: z.array(fileSummarySchema),
      unclassified: z.array(z.string()),
    })
  ),
  /** Directories that look like a backup but are not a complete one, and why. */
  unusable: z.array(z.object({ name: z.string(), reason: z.string() })),
});
export type ListBackupsResult = z.infer<typeof listBackupsResultSchema>;

type Listed =
  | { backup: ListBackupsResult['backups'][number] }
  | { unusable: ListBackupsResult['unusable'][number] };

/** What the directory `name` in `from` is, when it looks like a backup. */
async function readBackup(from: string, name: string): Promise<Listed | undefined> {
  if (name.startsWith(`.${BACKUP_PREFIX}`) && name.endsWith('.partial'))
    return { unusable: { name, reason: 'an unfinished backup: its copy failed or was cut off' } };
  if (!name.startsWith(BACKUP_PREFIX)) return undefined;
  const path = join(from, name);
  let raw: string;
  try {
    raw = await readFile(join(path, MANIFEST_FILE), 'utf8');
  } catch {
    return { unusable: { name, reason: `it has no readable ${MANIFEST_FILE}` } };
  }
  let parsed: ReturnType<typeof homeBackupManifestSchema.safeParse>;
  try {
    parsed = homeBackupManifestSchema.safeParse(JSON.parse(raw));
  } catch {
    return { unusable: { name, reason: `its ${MANIFEST_FILE} is not JSON` } };
  }
  if (!parsed.success)
    return {
      unusable: { name, reason: `its ${MANIFEST_FILE} does not read as a backup manifest` },
    };
  const manifest = parsed.data;
  // The manifest's inventory says what the backup holds; anything it lists that is gone or
  // changed makes it unusable. The database copy must be the file the copy wrote.
  const inventory: PayloadItem[] = [
    { path: DATABASE_FILE, type: 'file', bytes: manifest.database.bytes },
    ...manifest.files.flatMap(file =>
      file.items.map(item => ({ ...item, path: join(FILES_DIR, item.path) }))
    ),
  ];
  for (const item of inventory)
    if (!(await holds(path, join(path, item.path), item)))
      return {
        unusable: { name, reason: `${item.path}, which its manifest lists, is missing or changed` },
      };
  return {
    backup: {
      name,
      path,
      takenAt: manifest.takenAt,
      install: { home: manifest.install.home },
      engineVersion: manifest.engine.version,
      database: { quickCheck: manifest.database.quickCheck, bytes: manifest.database.bytes },
      files: manifest.files.map(({ name: fileName, secret, bytes }) => ({
        name: fileName,
        secret,
        bytes,
      })),
      unclassified: manifest.unclassified,
    },
  };
}

/** List the backups in a directory, from their manifests. */
const listBackups = operation(operatorDeclarations.listBackups, {
  input: listBackupsInputSchema,
  result: listBackupsResultSchema,
  refusals: { set: homeBackupRefusals, codes: ['not_permitted', 'destination_missing'] },
  run: async (deps, { from }, actor) => {
    if (!(await permitted(deps, actor))) return notPermitted();
    let children;
    try {
      children = await readdir(from, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return refuse({ code: 'destination_missing', message: `There is no directory at ${from}.` });
    }
    const listed = await Promise.all(
      children.filter(child => child.isDirectory()).map(child => readBackup(from, child.name))
    );
    const backups = listed.flatMap(entry => (entry && 'backup' in entry ? [entry.backup] : []));
    const unusable = listed.flatMap(entry =>
      entry && 'unusable' in entry ? [entry.unusable] : []
    );
    backups.sort((a, b) => a.takenAt.localeCompare(b.takenAt));
    unusable.sort((a, b) => a.name.localeCompare(b.name));
    return { ok: true, result: { backups, unusable } };
  },
});

/** The backup operations; each is an entry on the operator table. */
export const homeBackupOperationEntries = { backup, listBackups } as const;

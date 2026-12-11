/**
 * What a backup of the Archon home holds: the one place that decides, for every top-level
 * entry of the home, whether a backup copies it, takes it as the database, or leaves it out
 * and why. A name not listed here is `unclassified`: a backup names it rather than skipping
 * it silently, so a new file in the home (a new secret among them) shows up in every backup
 * until it is classified here.
 */
import { basename, join, relative, resolve } from 'node:path';
import { readGitHubAppEnv } from './github-token-env';
import { getArchonHome, isPathInside } from './home-paths';

export type HomeEntry =
  /** Operator-owned: copied. A secret file keeps owner-only permissions in the backup. */
  | { backup: 'copy'; kind: 'file' | 'dir'; secret: boolean }
  /** The SQLite store: copied consistently through `VACUUM INTO`, never as a file. */
  | { backup: 'database' }
  /** Rebuildable, per-process or regenerated state: not needed to restore the install. */
  | { backup: 'skip'; reason: string };

const DATABASE_SIDECAR = 'the database copy is taken by VACUUM INTO';

/** Every known top-level entry of the home, by name. */
export const HOME_ENTRIES = {
  'config.yaml': { backup: 'copy', kind: 'file', secret: false },
  '.env': { backup: 'copy', kind: 'file', secret: true },
  'credential-key': { backup: 'copy', kind: 'file', secret: true },
  bindings: { backup: 'copy', kind: 'dir', secret: false },
  // `pack bindings --apply` rewrites its own trigger files, but hand-written ones live beside
  // them and the two cannot be told apart, so the whole directory is copied.
  triggers: { backup: 'copy', kind: 'dir', secret: false },
  workflows: { backup: 'copy', kind: 'dir', secret: false },
  commands: { backup: 'copy', kind: 'dir', secret: false },
  scripts: { backup: 'copy', kind: 'dir', secret: false },
  // The web push keys: subscriptions are bound to them, so a restore needs the same pair.
  'web-push-vapid.json': { backup: 'copy', kind: 'file', secret: true },
  // Kept for the home's life, so a restored home answers with the same id.
  'store-id': { backup: 'copy', kind: 'file', secret: false },
  'archon.db': { backup: 'database' },
  'archon.db-wal': { backup: 'skip', reason: DATABASE_SIDECAR },
  'archon.db-shm': { backup: 'skip', reason: DATABASE_SIDECAR },
  store: { backup: 'skip', reason: 'the file store cannot be copied consistently' },
  workspaces: { backup: 'skip', reason: 'clones and run artifacts, rebuilt by runs' },
  worktrees: { backup: 'skip', reason: 'worktrees, rebuilt by runs' },
  logs: { backup: 'skip', reason: 'logs' },
  temp: { backup: 'skip', reason: 'per-process scratch' },
  'packs-live': { backup: 'skip', reason: 'installed pack copies, reinstalled from their source' },
  'staged-source': { backup: 'skip', reason: 'staged update sources, rebuilt by update' },
  cache: { backup: 'skip', reason: 'cache' },
  server: { backup: 'skip', reason: 'downloaded server builds' },
  'web-dist': { backup: 'skip', reason: 'downloaded web builds' },
  bin: { backup: 'skip', reason: 'installed binaries' },
  vendor: { backup: 'skip', reason: 'placed binaries' },
  plugins: { backup: 'skip', reason: 'installed plugins, reinstalled with archon plugin install' },
  artifacts: { backup: 'skip', reason: 'web UI uploads, ephemeral' },
  'server.json': { backup: 'skip', reason: 'the live server record, rewritten by the server' },
  'server-records': { backup: 'skip', reason: 'live server records, rewritten by each server' },
  schedules: { backup: 'skip', reason: 'native schedule definitions, rewritten by archon' },
  'install.json': { backup: 'skip', reason: 'written by the install' },
  'telemetry-id': { backup: 'skip', reason: 'telemetry state' },
  'tier-notice.json': { backup: 'skip', reason: 'notice state' },
  'update-check.json': { backup: 'skip', reason: 'update check cache' },
} as const satisfies Readonly<Record<string, HomeEntry>>;

/** Families of entries named with a suffix; each is skipped like a listed entry. */
const SKIPPED_PREFIXES: readonly { prefix: string; reason: string }[] = [
  { prefix: 'telemetry-notice-shown-', reason: 'telemetry state' },
  { prefix: 'telemetry-started-', reason: 'telemetry state' },
];

export type HomeEntryName = keyof typeof HOME_ENTRIES;

/** How a backup treats the top-level home entry `name`. */
export function classifyHomeEntry(name: string): HomeEntry | { backup: 'unclassified' } {
  if (Object.hasOwn(HOME_ENTRIES, name)) return HOME_ENTRIES[name as HomeEntryName];
  const family = SKIPPED_PREFIXES.find(({ prefix }) => name.startsWith(prefix));
  return family === undefined
    ? { backup: 'unclassified' }
    : { backup: 'skip', reason: family.reason };
}

/** The env key that names the GitHub App key file, which may live anywhere. */
export const APP_KEY_ENV = 'GITHUB_APP_PRIVATE_KEY_PATH';

/**
 * A file a backup copies: where it is, and where it goes under the backup's `files/`
 * directory. `originalPath` is set for a file outside the home, so a restore knows where it
 * came from.
 */
export interface HomeBackupSource {
  name: string;
  path: string;
  kind: 'file' | 'dir';
  secret: boolean;
  stored: string;
  originalPath?: string;
}

/**
 * Every operator-owned entry a backup of the home copies, present or not: the `copy` entries
 * of {@link HOME_ENTRIES}, and the GitHub App key file `env` names, wherever it lives. An
 * inline App key lives in `.env`, which is copied anyway.
 */
export function homeBackupSources(
  home: string = getArchonHome(),
  env: NodeJS.ProcessEnv = process.env
): HomeBackupSource[] {
  const sources: HomeBackupSource[] = Object.entries(HOME_ENTRIES).flatMap(([name, entry]) =>
    entry.backup === 'copy'
      ? [{ name, path: join(home, name), kind: entry.kind, secret: entry.secret, stored: name }]
      : []
  );
  const appKey = readGitHubAppEnv(env)[APP_KEY_ENV]?.trim();
  if (appKey) {
    const path = resolve(appKey);
    const inHome = isPathInside(home, path);
    const stored = inHome
      ? relative(resolve(home), path)
      : join('external', APP_KEY_ENV, basename(path));
    sources.push({
      name: APP_KEY_ENV,
      path,
      kind: 'file',
      secret: true,
      stored,
      ...(inHome ? {} : { originalPath: path }),
    });
  }
  return sources;
}

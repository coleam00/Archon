/**
 * What a backup of the Archon home holds: the one place that decides, for every top-level
 * entry of the home, whether a backup copies it, takes it as the database, or leaves it out
 * and why. A name not listed here is `unclassified`: a backup names it rather than skipping
 * it silently, so a new file in the home (a new secret among them) shows up in every backup
 * until it is classified here.
 */
import { basename, join, relative, resolve } from 'node:path';
import { githubAppPrivateKeySource } from './github-token-env';
import { getArchonHome, isPathInside } from './home-paths';

export type HomeEntry =
  /** Operator-owned: copied. A secret file keeps owner-only permissions in the backup. */
  | { backup: 'copy'; kind: 'file' | 'dir'; secret: boolean }
  /** The SQLite store: copied consistently through `VACUUM INTO`, never as a file. */
  | { backup: 'database' }
  /** Rebuildable, per-process or regenerated state: not needed to restore the install. */
  | { backup: 'skip'; reason: string };

const DATABASE_SIDECAR = 'the database copy is taken by VACUUM INTO';

/**
 * Every known top-level entry of the home, by name. `holds` is its line on the docs page
 * `reference/home`, which `scripts/generate-docs-tables.ts` writes.
 */
export const HOME_ENTRIES = {
  'config.yaml': { holds: "the install's settings", backup: 'copy', kind: 'file', secret: false },
  '.env': {
    holds: "the install's environment variables, secrets included",
    backup: 'copy',
    kind: 'file',
    secret: true,
  },
  'credential-key': {
    holds: 'the key that decrypts stored credentials',
    backup: 'copy',
    kind: 'file',
    secret: true,
  },
  bindings: {
    holds: 'the rule files of a pack, as `archon pack bindings` wrote them',
    backup: 'copy',
    kind: 'dir',
    secret: false,
  },
  // `pack bindings --apply` rewrites its own trigger files, but hand-written ones live beside
  // them and the two cannot be told apart, so the whole directory is copied.
  triggers: {
    holds: 'the rules in force, one file each',
    backup: 'copy',
    kind: 'dir',
    secret: false,
  },
  // Event sources and bindings. A source names its webhook secret's variable, never the secret.
  events: {
    holds: 'event sources and the rules they start',
    backup: 'copy',
    kind: 'dir',
    secret: false,
  },
  workflows: {
    holds: 'your workflows for every project',
    backup: 'copy',
    kind: 'dir',
    secret: false,
  },
  commands: {
    holds: 'your command files for every project',
    backup: 'copy',
    kind: 'dir',
    secret: false,
  },
  scripts: { holds: 'your scripts for every project', backup: 'copy', kind: 'dir', secret: false },
  // The web push keys: subscriptions are bound to them, so a restore needs the same pair.
  'web-push-vapid.json': {
    holds: 'the keys for browser alerts',
    backup: 'copy',
    kind: 'file',
    secret: true,
  },
  // Kept for the home's life, so a restored home answers with the same id.
  'store-id': {
    holds:
      "this home's own id, which its runs record; keep it when you move the home, and never copy it to a second machine",
    backup: 'copy',
    kind: 'file',
    secret: false,
  },
  // Kept for the home's life, so a restored home records on and drains the same hosts.
  'trigger-host.json': {
    holds: 'the host whose starts this install runs',
    backup: 'copy',
    kind: 'file',
    secret: false,
  },
  'archon.db': {
    holds: 'the SQLite database: runs, items, projects, credentials',
    backup: 'database',
  },
  'archon.db-wal': {
    holds: 'recent SQLite writes; the copy of `archon.db` includes them',
    backup: 'skip',
    reason: DATABASE_SIDECAR,
  },
  'archon.db-shm': {
    holds: 'SQLite shared memory, part of the database',
    backup: 'skip',
    reason: DATABASE_SIDECAR,
  },
  store: {
    holds: 'runs and state when `store: files` is set',
    backup: 'skip',
    reason: 'the file store cannot be copied consistently',
  },
  workspaces: {
    holds: "each project's clone, worktrees, and the artifacts, log and source of its runs",
    backup: 'skip',
    reason: 'clones and run artifacts, rebuilt by runs',
  },
  worktrees: {
    holds: 'worktrees that belong to no project folder',
    backup: 'skip',
    reason: 'worktrees, rebuilt by runs',
  },
  logs: { holds: 'process logs', backup: 'skip', reason: 'logs' },
  temp: { holds: 'scratch files', backup: 'skip', reason: 'per-process scratch' },
  'staged-source': {
    holds: 'workflow files of runs being prepared',
    backup: 'skip',
    reason: 'staged update sources, rebuilt by update',
  },
  cache: {
    holds: 'answers kept from the forge, and the pages that `archon docs` wrote; safe to delete',
    backup: 'skip',
    reason: 'cache',
  },
  server: { holds: 'downloaded server builds', backup: 'skip', reason: 'downloaded server builds' },
  'web-dist': {
    holds: 'downloaded console builds',
    backup: 'skip',
    reason: 'downloaded web builds',
  },
  bin: {
    holds: 'helpers Archon puts on the `PATH` of runs, and `archon.exe` on Windows',
    backup: 'skip',
    reason: 'installed binaries',
  },
  vendor: {
    holds: 'agent binaries you placed there, such as `vendor/codex/codex`',
    backup: 'skip',
    reason: 'placed binaries',
  },
  plugins: {
    holds: 'installed providers, plugins and packs',
    backup: 'skip',
    reason: 'installed plugins and packs, added again with archon plugin add',
  },
  artifacts: {
    holds:
      'files sent with a console or Slack message, until the reply ends; a run started from it keeps its own copies',
    backup: 'skip',
    reason: 'files sent with a chat message, ephemeral',
  },
  'server.json': {
    holds: 'where the running server listens',
    backup: 'skip',
    reason: 'the live server record, rewritten by the server',
  },
  'server-records': {
    holds: 'one record per running server',
    backup: 'skip',
    reason: 'live server records, rewritten by each server',
  },
  'event-watchers': {
    holds: 'which process watches for events, and its last pass',
    backup: 'skip',
    reason: 'live watcher records, rewritten by each watcher',
  },
  'leftover-processes.json': {
    holds: 'the processes that ended runs left running, as Archon last found them',
    backup: 'skip',
    reason: 'a listing of live processes, rewritten by each search',
  },
  schedules: {
    holds: 'timer definitions on Windows',
    backup: 'skip',
    reason: 'native schedule definitions, rewritten by archon',
  },
  'install.json': {
    holds: 'the path and version of the installed `archon`',
    backup: 'skip',
    reason: 'written by the install',
  },
  'telemetry-id': {
    holds: 'the random id of anonymous telemetry',
    backup: 'skip',
    reason: 'telemetry state',
  },
  'tier-notice.json': {
    holds: 'which notices an earlier version showed',
    backup: 'skip',
    reason: 'notice state',
  },
  'update-check.json': {
    holds: 'the last look for a newer release',
    backup: 'skip',
    reason: 'update check cache',
  },
  'prepared-update.json': {
    holds: 'on Docker, the update whose first `archon update` ran and whose second did not yet',
    backup: 'skip',
    reason: 'the state of one update, written and removed by archon update',
  },
  restores: {
    holds: 'what `archon home restore` replaced; delete it when you no longer need it',
    backup: 'skip',
    reason: 'what a restore replaced, kept for the operator to inspect or delete',
  },
} as const satisfies Readonly<Record<string, HomeEntry & { holds: string }>>;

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

/**
 * A file or directory a backup copies, and where it goes under the backup's `files/`
 * directory: read from `path`, or, for an App key set inline in the environment, written from
 * `contents`. `originalPath` is set for a file outside the home, so a restore knows where it
 * came from.
 */
export type HomeBackupSource = HomeFileSource | (BackupSourceBase & { contents: string });

interface BackupSourceBase {
  name: string;
  kind: 'file' | 'dir';
  secret: boolean;
  stored: string;
  originalPath?: string;
}

/** A source read from a file or directory. */
export type HomeFileSource = BackupSourceBase & { path: string };

/** The `copy` entries of {@link HOME_ENTRIES} under `home`, present or not. */
export function homeBackupSources(home: string = getArchonHome()): HomeFileSource[] {
  return Object.entries(HOME_ENTRIES).flatMap(([name, entry]) =>
    entry.backup === 'copy'
      ? [{ name, path: join(home, name), kind: entry.kind, secret: entry.secret, stored: name }]
      : []
  );
}

/**
 * The file the install's environment names, as a backup holds it: the GitHub App private key,
 * by the runtime's own precedence (`githubAppPrivateKeySource`). The runtime reads it from the
 * process environment, which the install's `.env` feeds, so a setting made only in the
 * environment is held too. An inline key is stored by value as
 * `external/GITHUB_APP_PRIVATE_KEY`; a key file at its place in the home, or under
 * `external/<env key>/` from elsewhere, with `originalPath`.
 */
export function envFileBackupSources(
  home: string = getArchonHome(),
  env: NodeJS.ProcessEnv = process.env
): HomeBackupSource[] {
  const sources: HomeBackupSource[] = [];
  const appKey = githubAppPrivateKeySource(env);
  if (appKey?.kind === 'inline') {
    const name = 'GITHUB_APP_PRIVATE_KEY';
    sources.push({
      name,
      kind: 'file',
      secret: true,
      stored: join('external', name),
      contents: appKey.value,
    });
  } else if (appKey?.kind === 'path')
    sources.push(namedFileBackupSource(home, 'GITHUB_APP_PRIVATE_KEY_PATH', appKey.path));
  return sources;
}

/**
 * A file the install names by path, held under `name`: at its place in the home, or under
 * `external/<name>/` from elsewhere, with `originalPath`. Secret, since such a file may hold
 * a key.
 */
function namedFileBackupSource(home: string, name: string, value: string): HomeFileSource {
  const path = resolve(value);
  const inHome = isPathInside(home, path);
  return {
    name,
    path,
    kind: 'file',
    secret: true,
    stored: inHome ? relative(resolve(home), path) : join('external', name, basename(path)),
    ...(inHome ? {} : { originalPath: path }),
  };
}

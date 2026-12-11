/**
 * The engine reads and writes `archon update` makes, each through the function that owns the
 * fact: the store's holds, `listLiveRuns`, `readWakeJob`, the server record, the trigger
 * files and the install-host drain. Loaded only by the route, so the update's unit tests load
 * none of it.
 *
 * The store is first opened read-only (`getDatabase({ readOnly: true })`): preflight and a
 * dry run create, migrate and write nothing, and a SQLite file that does not exist yet stays
 * absent. `openForWrites` closes that connection and opens the install for writes, with the
 * execution host `archon hold` uses, only when the update is allowed to write.
 */
import { realpathSync } from 'node:fs';
import { BUNDLED_IS_BINARY, getPluginsPath } from '@archon/paths';
import { readLiveServerRecord } from '@archon/paths/server-discovery';
import { FIRST_PARTY_PLUGIN_REPO } from '@archon/plugin-manifest';
import { scanReceipts } from '@archon/plugin-manifest/store';
import { loadOpenedStoreKind } from '@archon/core/config/store-selection';
import { DatabaseAbsentError } from '@archon/core/db/adapters/read-only';
import { closeDatabase, getDatabase, getSqliteDbPath } from '@archon/core/db/connection';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { getTriggersPath, readOnBindings } from '@archon/core/workflows/trigger-files';
import { INSTALL_HOLD_ID, type Hold } from '@archon/workflows/schemas/hold';
import { requireCliUserId } from '../utils/cli-user';
import { installationOf } from '../utils/cli-program-arguments';
import { engineFingerprint } from '../utils/engine-fingerprint';
import { githubRelease, latestReleaseTag } from '../utils/github-release';
import { drainFailureReasons, drainInstallHosts } from '../utils/install-hosts';
import { spawnAdmitted } from '../utils/spawn-admitted';
import { createCliWorkflowHost } from '../utils/workflow-host';
import { drainFailureAdvice } from './hold';
import type { CommandResult, InstallWrites, Store, UpdateDeps, WorkflowSource } from './update';
import type { InstallHold, Restart } from './update-report';
import { readWakeJob } from './wake-schedule';
import { listLiveRuns } from './workflow-held-starts';

const INSTALL = { scope: 'install' } as const;

/** Who set the hold and when, as the report shows it. */
const installHold = ({ setBy, setAt }: Hold): InstallHold => ({ setBy, setAt });

async function exec(
  argv: string[],
  cwd: string,
  env?: Record<string, string>
): Promise<CommandResult> {
  const child = Bun.spawn(argv, {
    cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    ...(env ? { env: { ...process.env, ...env } } : {}),
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

export async function backupSqlite(path: string, dest: string): Promise<string> {
  const { Database } = await import('bun:sqlite');
  // VACUUM INTO writes a consistent copy from one read transaction, so writers may go on.
  const source = new Database(path, { readonly: true });
  try {
    source.run('VACUUM INTO ?', [dest]);
  } finally {
    source.close();
  }
  const copy = new Database(dest, { readonly: true });
  try {
    return copy
      .query('PRAGMA quick_check')
      .values()
      .map(row => String(row[0]))
      .join('; ');
  } finally {
    copy.close();
  }
}

/**
 * Open the store read-only. A SQLite file not created yet is reported, not created; one at
 * another schema is refused (`DatabaseSchemaNotCurrentError`) rather than migrated.
 */
async function openReadOnly(): Promise<Store> {
  const kind = await loadOpenedStoreKind();
  if (kind === 'files')
    throw new Error('the install uses the file store, which has no install hold');
  try {
    // PostgreSQL checks its schema on the first query: run one, so a refusal comes from here.
    await getDatabase({ readOnly: true }).query('SELECT 1');
  } catch (error) {
    if (error instanceof DatabaseAbsentError)
      return { kind: 'sqlite', path: error.path, exists: false };
    throw error;
  }
  return kind === 'sqlite' ? { kind, path: getSqliteDbPath(), exists: true } : { kind };
}

/** `archon serve`, by the record the server keeps for this home; nothing is matched by name. */
export function readServices(): Restart[] {
  const serve = readLiveServerRecord();
  return serve ? [{ kind: 'serve', pid: serve.pid, port: serve.port }] : [];
}

async function discoverSources(): Promise<WorkflowSource[]> {
  const { bindings, unread } = await readOnBindings(getTriggersPath());
  // A file that does not read may name a pack source; preflight refuses rather than skip it.
  if (unread.length > 0) throw new Error(unread.map(({ reason }) => reason).join('; '));
  return bindings.flatMap(({ binding }) =>
    binding.launch.discoveryCwd
      ? [{ source: binding.launch.discoveryCwd, cwd: binding.launch.cwd }]
      : []
  );
}

/**
 * `archon` is the argv of the CLI being updated: the checkout's `cli.ts` under this Bun, or
 * the executable path of a release binary, which after the move runs the new one: the
 * quick installer's swapped file, or Homebrew's `<prefix>/bin/archon` link. The revision is
 * read through that path too, not this process's own file: Homebrew's upgrade deletes the
 * versioned file this process runs, while the restarted wake watch loads the new one.
 * `binary` says which kind of CLI `archon` is, as `installationOf` and `engineFingerprint`
 * read it: this build's own kind outside tests.
 */
export async function connectUpdateDeps(
  archon: [string, ...string[]],
  forgeTrustedEnv: NodeJS.ProcessEnv,
  binary: boolean = BUNDLED_IS_BINARY
): Promise<UpdateDeps> {
  const store = await openReadOnly();
  // Every store function reads through whichever connection is open, so the reads below go
  // through the read-only one until `openForWrites` replaces it.
  const reader = { deps: { store: createWorkflowStore() } };
  let database = store.kind === 'sqlite' && !store.exists ? 'absent' : 'open';

  const openForWrites = async (): Promise<InstallWrites> => {
    await closeDatabase();
    database = 'open';
    // As `archon hold` builds it: records the loaded engine, so a drain after the
    // code changed leaves a failed preparation for a process on the new code.
    const host = await createCliWorkflowHost({ forgeTrustedEnv });
    return {
      setHold: async () => {
        const { hold, alreadySet, setId } = await host.deps.store.setHold({
          target: INSTALL,
          setBy: requireCliUserId(),
          reason: 'archon update',
        });
        if (alreadySet) return { hold: installHold(hold), alreadySet };
        // This binary wrote the row just now, with a set id.
        if (setId === null) throw new Error('The install hold was set without a set id.');
        return { hold: installHold(hold), alreadySet, setId };
      },
      liftIfSet: async setId =>
        (await host.deps.store.liftHold(INSTALL, { setId })).lifted === 'hold',
      startHeld: async () => {
        const { failures } = await drainInstallHosts(host, {
          // The updated CLI, not this process's own file, which the move may have removed.
          dispatch: (requestId, hostId) => spawnAdmitted(host, requestId, hostId, archon),
        });
        return failures.map(failure =>
          drainFailureAdvice({
            ...(failure.hostId === undefined ? {} : { hostId: failure.hostId }),
            error: drainFailureReasons([failure.error]),
          })
        );
      },
    };
  };

  return {
    exec,
    archon: (...args) => [...archon, ...args],
    store,
    currentHold: async () => {
      if (database === 'absent') return null;
      const { holds } = await reader.deps.store.listHolds();
      const hold = holds.find(entry => entry.id === INSTALL_HOLD_ID);
      return hold ? installHold(hold) : null;
    },
    runs: async () => (database === 'absent' ? { live: [], paused: 0 } : listLiveRuns(reader)),
    wakeJob: () => readWakeJob(),
    installation: () => installationOf(archon, binary),
    revision: () => engineFingerprint(archon[0], binary),
    services: async () => readServices(),
    discoverSources,
    openForWrites,
    backupSqlite,
    latestRelease: () => latestReleaseTag(FIRST_PARTY_PLUGIN_REPO),
    release: tag => githubRelease(FIRST_PARTY_PLUGIN_REPO, tag),
    installedPlugins: () => scanReceipts(getPluginsPath()),
    archonOnPath: () => {
      const found = Bun.which('archon');
      return found ? realpathSync(found) : null;
    },
    sleep: ms => Bun.sleep(ms),
    now: () => new Date(),
  };
}

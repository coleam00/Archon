/**
 * The engine reads and writes `archon update` makes, each through the function that owns the
 * fact: the store's holds, `listLiveRuns`, `readWakeJob`, the server record, the trigger
 * files and the install-host drain. Loaded only by the route, so the update's unit tests load
 * none of it.
 *
 * The store is first opened read-only (`getDatabase({ readOnly: true })`): preflight and a
 * dry run create, migrate and write nothing, and a SQLite file that does not exist yet stays
 * absent. `openForWrites` closes that connection and opens the install for writes, with an
 * executing workflow host (`installUpdateHoldDeps`), only when the update is allowed to write;
 * its hold is set and withdrawn through the operator table's hold operations, as the operator.
 */
import { realpathSync } from 'node:fs';
import { BUNDLED_IS_BINARY, getPluginsPath } from '@archon/paths';
import { readLiveServerRecord } from '@archon/paths/server-discovery';
import { FIRST_PARTY_PLUGIN_REPO } from '@archon/plugin-manifest';
import { scanReceipts } from '@archon/plugin-manifest/store';
import { loadOpenedStoreKind } from '@archon/core/config/store-selection';
import { DatabaseAbsentError } from '@archon/core/db/adapters/read-only';
import { closeDatabase, getDatabase, getSqliteDbPath } from '@archon/core/db/connection';
import { invokeOperation } from '@archon/core/operations/operation';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import { getTriggersPath, readOnBindings } from '@archon/core/workflows/trigger-files';
import { INSTALL_HOLD_ID, type Hold } from '@archon/workflows/schemas/hold';
import { cliActor } from '../utils/calling-node';
import { OPERATOR_CALLER } from '../utils/cli-caller';
import { installationOf } from '../utils/cli-program-arguments';
import { engineFingerprint } from '@archon/paths/engine-fingerprint';
import { githubRelease } from '@archon/core/plugins/github-release';
import type { QueuedStartDrain } from '@archon/core/operations/queued-start-drain';
import { createCliStoreReader } from '../utils/command-host';
import { writeStderr } from '../utils/stdout';
import { installUpdateHoldDeps, queuedStartDrainLines } from '../utils/install-hosts';
import { cliInstallDeps } from './operator-operations';
import type { CommandResult, InstallWrites, Store, UpdateDeps, WorkflowSource } from './update';
import { releaseLookup } from './update-pages';
import type { InstallHold, Restart } from './update-report';
import { readWakeJob } from './wake-schedule';
import { listLiveRuns } from '@archon/core/workflows/live-runs';

/** Who set the hold, when, and which set of it this is, as the report shows it. */
const installHold = ({ setBy, setAt, setId }: Hold): InstallHold => ({ setBy, setAt, setId });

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

/** The update's backup: the backup operation, as the operator, into `dir`. */
export const backupHome: UpdateDeps['backupHome'] = async dir =>
  invokeOperation(
    operatorOperations.backupCreate,
    await cliInstallDeps(),
    { to: dir },
    { kind: 'operator' },
    'cli'
  );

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
  const reader = { deps: { store: await createCliStoreReader() } };
  let database = store.kind === 'sqlite' && !store.exists ? 'absent' : 'open';

  const openForWrites = async (): Promise<InstallWrites> => {
    await closeDatabase();
    database = 'open';
    const deps = {
      ...(await installUpdateHoldDeps(forgeTrustedEnv, archon)),
      ...(await cliInstallDeps()),
    };
    const actor = cliActor(undefined, OPERATOR_CALLER);
    // The withdrawal drains what the hold kept; `startHeld` reports what that drain left.
    let drained: Pick<QueuedStartDrain, 'refusedStarts' | 'retryingStarts' | 'failures'> = {
      refusedStarts: [],
      retryingStarts: [],
      failures: [],
    };
    return {
      setHold: async () => {
        const outcome = await invokeOperation(
          operatorOperations.holdSet,
          deps,
          { install: true, reason: 'archon update' },
          actor,
          'cli'
        );
        if (!outcome.ok) throw new Error(outcome.refusal.message);
        const { hold, alreadySet } = outcome.result;
        if (alreadySet) return { hold: installHold(hold), alreadySet };
        // This binary wrote the row just now, with a set id.
        const { setId } = hold;
        if (setId === null) throw new Error('The install hold was set without a set id.');
        return { hold: installHold(hold), alreadySet, setId };
      },
      withdrawIfSet: async setId => {
        const outcome = await invokeOperation(
          operatorOperations.holdWithdraw,
          deps,
          { install: true, setId },
          actor,
          'cli'
        );
        if (!outcome.ok) {
          // The hold is no longer the update's set: someone withdrew it or set it again.
          if (outcome.refusal.code === 'nothing_to_withdraw') return false;
          throw new Error(outcome.refusal.message);
        }
        drained = outcome.result;
        return outcome.result.withdrawn === 'hold';
      },
      // Called only after `withdrawIfSet` withdrew, whose drain already ran.
      startHeld: async () => queuedStartDrainLines(drained, 'The hold is withdrawn'),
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
    backupHome,
    ...releaseLookup,
    announce: text => writeStderr(`${text}\n`),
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

/**
 * The engine reads and writes `archon update` makes, each through the function that owns the
 * fact: the store's holds, `listLiveRuns`, `readWakeJob`, the server and watch records, and
 * the trigger files. Loaded only by the route, so the update's tests load none of it.
 */
import { realpathSync } from 'node:fs';
import { currentProcessOwner, isPidProvablyGone } from '@archon/paths/process-owner';
import { readLiveServerRecord } from '@archon/paths/server-discovery';
import { loadOpenedStoreKind } from '@archon/core/config/store-selection';
import { getSqliteDbPath } from '@archon/core/db/connection';
import { getTriggersPath, readOnBindings } from '@archon/core/workflows/trigger-files';
import { readWakeLastPass, wakerPassPath } from '@archon/core/workflows/wake-last-pass';
import { INSTALL_HOLD_ID, type Hold } from '@archon/workflows/schemas/hold';
import { requireCliUserId } from '../utils/cli-user';
import { spawnAdmitted } from '../utils/spawn-admitted';
import { createCliWorkflowHost } from '../utils/workflow-host';
import { drainFailureAdvice, liftHoldAndDrain } from './hold';
import type {
  CommandResult,
  InstallHold,
  Restart,
  Store,
  UpdateDeps,
  WorkflowSource,
} from './update';
import { readWakeJob } from './wake-schedule';
import { listLiveRuns } from './workflow-held-starts';

const INSTALL = { scope: 'install' } as const;

/** Who set the hold and when: the report's shape, and the `setAt` the lift compares. */
const installHold = ({ setBy, setAt }: Hold): InstallHold => ({ setBy, setAt });

async function exec(argv: string[], cwd: string): Promise<CommandResult> {
  const child = Bun.spawn(argv, { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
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

async function readStore(): Promise<Store> {
  const kind = await loadOpenedStoreKind();
  if (kind === 'files')
    throw new Error('the install uses the file store, which has no install hold');
  return kind === 'sqlite' ? { kind, path: getSqliteDbPath() } : { kind };
}

/**
 * `archon serve` from its server record, and a wake watch started by hand from the record it
 * writes each pass, when it runs on this host. Both by recorded pid; nothing is matched by name.
 * Serve's own scheduler writes the watch record too, so a watch with serve's pid is serve.
 */
async function readServices(): Promise<Restart[]> {
  const serve = readLiveServerRecord();
  const restart: Restart[] = serve ? [{ kind: 'serve', pid: serve.pid, port: serve.port }] : [];
  const watch = await readWakeLastPass(wakerPassPath('watch'));
  if (
    watch.kind === 'read' &&
    watch.pass.host === currentProcessOwner.host &&
    watch.pass.pid !== serve?.pid &&
    !isPidProvablyGone(watch.pass.pid)
  )
    restart.push({ kind: 'watch', pid: watch.pass.pid });
  return restart;
}

async function discoverSources(): Promise<WorkflowSource[]> {
  const bindings = await readOnBindings(getTriggersPath());
  return bindings.flatMap(({ binding }) =>
    binding.launch.discoveryCwd
      ? [{ source: binding.launch.discoveryCwd, cwd: binding.launch.cwd }]
      : []
  );
}

/** Open the install the way `archon hold` does, so a lift drains as `hold lift` would. */
export async function connectUpdateDeps(
  checkout: string,
  forgeTrustedEnv: NodeJS.ProcessEnv
): Promise<UpdateDeps> {
  const store = await readStore();
  // Records the loaded engine, so a drain after the fast-forward leaves a failed preparation
  // for a process on the new code.
  const host = await createCliWorkflowHost({ forgeTrustedEnv });
  const dispatch = (requestId: string, hostId: string) => spawnAdmitted(host, requestId, hostId);
  const cli = `${checkout}/packages/cli/src/cli.ts`;
  return {
    exec,
    archon: (...args) => [process.execPath, cli, ...args],
    store,
    holds: {
      current: async () => {
        const { holds } = await host.deps.store.listHolds();
        const hold = holds.find(entry => entry.id === INSTALL_HOLD_ID);
        return hold ? installHold(hold) : null;
      },
      set: async () => {
        const { hold, alreadySet } = await host.deps.store.setHold({
          target: INSTALL,
          setBy: requireCliUserId(),
          reason: 'archon update',
        });
        return { hold: installHold(hold), alreadySet };
      },
      liftIfSetAt: async setAt => {
        const { lift, failures } = await liftHoldAndDrain(host, INSTALL, dispatch, { setAt });
        return { lifted: lift.lifted === 'hold', drainFailures: failures.map(drainFailureAdvice) };
      },
    },
    runs: () => listLiveRuns(host),
    wakeJob: () => readWakeJob(),
    services: readServices,
    discoverSources,
    backupSqlite,
    archonOnPath: () => {
      const found = Bun.which('archon');
      return found ? realpathSync(found) : null;
    },
    sleep: ms => Bun.sleep(ms),
    now: () => new Date(),
  };
}

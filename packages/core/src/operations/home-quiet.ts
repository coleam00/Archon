/**
 * Whether the home is quiet enough for an operator operation to write the store file, and the
 * claim that operation takes on it: the one owner of that decision, which restore
 * (`./home-restore`) and compact (`./home-compact`) both call, in the backup family's refusals.
 *
 * Quiet is decided from the facts the engine already owns: the server record
 * (`readLiveServerRecord`), the wakers' records (`wakerStanding`), the install hold, and the live
 * runs and waiting hand starts (`listLiveRuns`, `readHeldStarts`), each a refusal that names what
 * to stop. Records are advisory, so once they all say idle it also checks that no connection has
 * the store open (`isSqliteStoreOpen`), and again under the claim. It never marks a run.
 *
 * Over HTTP the operation runs inside the server, whose record and own connection hold the
 * store, so it always refuses there, naming the server or what its store records, and reads
 * through the server's connection without closing it.
 */
import { readLiveServerRecord } from '@archon/paths/server-discovery';
import { INSTALL_HOLD_ID } from '@archon/workflows/schemas/hold';
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import {
  archonCommand,
  WAKE_ONCE_ARGS,
  WAKE_SCHEDULE_REMOVE_ARGS,
} from '@archon/workflows/wake-schedule-commands';
import { DatabaseAbsentError, DatabaseAlreadyOpenError } from '../db/adapters/read-only';
import { closeDatabase, getDatabase, getSqliteDbPath } from '../db/connection';
import { listLiveRuns, readHeldStarts, type HeldStartsReader } from '../workflows/live-runs';
import { createWorkflowStore } from '../workflows/store-adapter';
import {
  CO_WRITER_GRACE_MS,
  wakerStanding,
  type WakerNotAbsent,
} from '../workflows/wake-last-pass';
import { refuse } from './home-backup-refusal';
import { recordedActorName, type RunActor } from './run-authorization';
import { isSqliteStoreOpen } from './sqlite-backup';

const INSTALL = { scope: 'install' } as const;

/** An operation that writes the store file, by the word its refusals name it with. */
export type QuietOperation = 'restore' | 'compact';

/** What each operation does to the store, as a waker refusal says it cannot. */
const STORE_WRITE: Record<QuietOperation, string> = {
  restore: 'replace it',
  compact: 'rewrite it',
};

/** The store reads the quiet check makes, through whichever connection is open. */
export function storeReader(): HeldStartsReader & {
  deps: { store: ReturnType<typeof createWorkflowStore> };
} {
  return { deps: { store: createWorkflowStore() } };
}

/** How long after its last pass a stopped watch or server waker counts as gone, in seconds. */
const GRACE_SECONDS = String(CO_WRITER_GRACE_MS / 1000);

/** The waker refusal's advice for the record that keeps a waker possible. */
function wakerAdvice(op: QuietOperation, verdict: WakerNotAbsent): string {
  switch (verdict.record) {
    case 'store':
      return 'The store is PostgreSQL, which another home may wake.';
    case 'job':
      return `The installed wake job may run: remove the installed wake schedule (on the CLI: \`${archonCommand(WAKE_SCHEDULE_REMOVE_ARGS)}\`), and install it again after the ${op}.`;
    case 'once':
      return `A one-shot wake (on the CLI: \`${archonCommand(WAKE_ONCE_ARGS)}\` without \`--watch\`) has run and may run again. Once no cron or person runs it, delete ${verdict.path}.`;
    case 'watch':
      return `A wake watcher or the Archon server passed at ${verdict.lastPass}. ${watchAdvice(op, verdict)}`;
    case 'unreadable':
      return `The waker record ${verdict.path} does not read: inspect it, and delete it once no waker runs.`;
  }
}

/** What to do about a watch/serve record, by why it still keeps a waker possible. */
function watchAdvice(
  op: QuietOperation,
  { path, lastPass, reason }: Extract<WakerNotAbsent, { record: 'watch' }>
) {
  const neverExpires = `so the record will not expire. Once no wake watcher or Archon server runs for this home, delete ${path} and run ${op} again.`;
  switch (reason) {
    case 'recent':
      return `If one still runs, stop it. A stopped waker counts as gone ${GRACE_SECONDS} seconds after its last pass: run ${op} again from ${new Date(Date.parse(lastPass) + CO_WRITER_GRACE_MS).toISOString()} on.`;
    case 'pid_live':
      return `Its process on this host may still run: stop it, then run ${op} again. If no wake watcher or Archon server runs for this home, another process now has its pid: delete ${path} and run ${op} again.`;
    case 'other_host':
      return `Its record names another host, where ${op} cannot tell whether it still runs, ${neverExpires}`;
    case 'no_host':
      return `An older Archon wrote its record without a host, so ${op} cannot tell whether it still runs, ${neverExpires}`;
  }
}

/** The refusal for a server or a waker that may hold the store, read from their records. */
async function processRefusal(op: QuietOperation, now: Date) {
  const server = readLiveServerRecord();
  if (server !== null)
    return refuse({
      code: 'server_running',
      pid: server.pid,
      port: server.port,
      message: `The Archon server runs for this home (pid ${String(server.pid)}, port ${String(server.port)}) and holds its store. Stop it, wait ${GRACE_SECONDS} seconds for its waker to count as gone, then run ${op} again.`,
    });
  const verdict = await wakerStanding(now);
  if (verdict.standing === 'absent') return undefined;
  return refuse({
    code: 'waker_may_run',
    record: verdict.record,
    ...('path' in verdict ? { path: verdict.path } : {}),
    message: `A waker may still open the store, so ${op} cannot ${STORE_WRITE[op]}. ${wakerAdvice(op, verdict)}`,
  });
}

/** The refusal for runs the store records as live or waiting on a hold. It never marks one. */
async function runsRefusal(op: QuietOperation, reader: HeldStartsReader) {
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
    message: `The store records runs as live or waiting on a hold: ${runs.map(run => `${run.runId} (${run.state})`).join(', ')}. Wait for them to end. If a run's process is gone, settle it with runAbandon (on the CLI: \`archon workflow abandon --run <id>\`); ${op} never marks a run.`,
  });
}

/** The install hold, when set. */
export async function installHold(reader: ReturnType<typeof storeReader>) {
  const { holds } = await reader.deps.store.listHolds();
  return holds.find(hold => hold.id === INSTALL_HOLD_ID);
}

function installHeld(op: QuietOperation, { setBy, setAt }: { setBy: string; setAt: string }) {
  return refuse({
    code: 'install_held',
    setBy,
    setAt,
    message: `The install hold is set (by ${setBy} at ${setAt}): an Archon update, a restore, a compact or an operator holds the install, and ${op} cannot tell whether that process still runs. If none does, withdraw it with holdWithdraw and install: true (on the CLI: \`archon hold withdraw --install\`) and run ${op} again.`,
  });
}

/** The refusal for a store that exists but does not open, so the operation cannot read its runs. */
function storeUnreadable(op: QuietOperation, error: unknown) {
  const reason = error instanceof Error ? error.message : String(error);
  return refuse({
    code: 'store_unreadable',
    reason,
    message: `The store at ${getSqliteDbPath()} does not open, so ${op} cannot read its runs: ${reason}. Once you have confirmed no Archon process uses this home, move archon.db, archon.db-wal and archon.db-shm aside yourself, then run ${op} again.`,
  });
}

/**
 * The refusal while a connection has the store open, in this process or another, that no record
 * names: a server whose discovery record did not write, a command. It is checked once every
 * record says idle, so a refusal names what the records know first, and again under the claim.
 * The probe changes neither the store nor its WAL; see `isSqliteStoreOpen`.
 */
async function storeInUseRefusal(op: QuietOperation) {
  const path = getSqliteDbPath();
  let open: boolean;
  try {
    open = await isSqliteStoreOpen(path);
  } catch (error) {
    return storeUnreadable(op, error);
  }
  if (!open) return undefined;
  return refuse({
    code: 'store_in_use',
    message: `A process has the store at ${path} open, and no server, waker or run record names it. Stop every Archon process that uses this home: the server (on the CLI: \`archon serve\`), a wake watcher, a running workflow or command. Then run ${op} again.`,
  });
}

/**
 * Read the current store's install hold and its live and waiting runs, and refuse while either
 * says the install is in use. When this process already has the store open (a server serving
 * the call), the reads go through that connection, which stays open. Otherwise the store is
 * opened read-only, which writes nothing, and closed again. `absent` when the home has no store,
 * so there is nothing to hold.
 */
async function currentStoreRefusal(op: QuietOperation) {
  let opened = true;
  try {
    await getDatabase({ readOnly: true }).query('SELECT 1');
  } catch (error) {
    if (error instanceof DatabaseAlreadyOpenError) opened = false;
    else {
      await closeDatabase();
      if (error instanceof DatabaseAbsentError) return { absent: true as const };
      return storeUnreadable(op, error);
    }
  }
  try {
    const reader = storeReader();
    const hold = await installHold(reader);
    if (hold !== undefined) return installHeld(op, hold);
    return (await runsRefusal(op, reader)) ?? { absent: false as const };
  } finally {
    if (opened) await closeDatabase();
  }
}

/**
 * The refusal naming what may still use the store, or `hasStore`: false when the home has no
 * store yet. It reads only, so a refused operation leaves the home as it was.
 */
export async function quietHomeRefusal(op: QuietOperation, now: Date) {
  const processRefused = await processRefusal(op, now);
  if (processRefused) return processRefused;
  const current = await currentStoreRefusal(op);
  if ('ok' in current) return current;
  // Last: what the records name is the better refusal, and inside a server its own connection
  // holds the store, so this refuses there.
  const inUse = await storeInUseRefusal(op);
  if (inUse) return inUse;
  return { ok: true as const, hasStore: !current.absent };
}

/**
 * Claim the home for a write to the store file. With a store, set the install hold, the engine's
 * word that this process owns the install, and check again that nothing started since
 * `quietHomeRefusal`. `now` is read only once the hold is set. Then, with this process's
 * connection closed, check that no connection has the store open. On a refusal the hold is
 * withdrawn, only when this call set it: a hold someone else set stays theirs. The connection
 * is closed either way. `setId` names the hold this call set, null when it set none.
 */
export async function claimQuietHome(
  op: QuietOperation,
  claim: { now: () => Date; actor: RunActor; via: RecordSurface; reason: string; hasStore: boolean }
) {
  let setId: string | null = null;
  let refused;
  if (claim.hasStore) {
    const reader = storeReader();
    const set = await reader.deps.store.setHold({
      target: INSTALL,
      setBy: recordedActorName(claim.actor, claim.via),
      reason: claim.reason,
    });
    // An already set hold comes back with its own setter's set id, which is not ours to withdraw.
    setId = set.alreadySet ? null : set.hold.setId;
    refused = set.alreadySet
      ? installHeld(op, set.hold)
      : ((await processRefusal(op, claim.now())) ?? (await runsRefusal(op, reader)));
    await closeDatabase();
  }
  refused ??= await storeInUseRefusal(op);
  if (refused) {
    await releaseQuietHome(setId);
    return refused;
  }
  return { ok: true as const, setId };
}

/** Withdraw the install hold `claimQuietHome` set, when it set one, and close the connection. */
export async function releaseQuietHome(setId: string | null): Promise<void> {
  if (setId === null) return;
  await storeReader().deps.store.withdrawHold(INSTALL, { setId });
  await closeDatabase();
}

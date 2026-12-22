/**
 * Holds (`archon hold set|allow|withdraw`) as stored: the install hold in its own one-row table
 * (`remote_agent_install_hold`, which older binaries read too), holds on a project or item in
 * `remote_agent_holds`, allows in `remote_agent_hold_allows`, each naming the one hold it
 * excepts, and the engine's run holds in `remote_agent_run_holds`. The rule that decides a
 * start is `keepingHolds`; this module reads its facts. A run hold's occupancy is read where
 * a run's is (`liveRunHolderCondition`, `liveAdmissionRunsSql`).
 *
 * Every write takes `lockAdmission`, and every admission reads the holds under the same lock
 * (`readHoldCover`), so an admission and a hold write are ordered: none commits after a hold
 * that keeps it, and a start a hold turned back is pending again before the withdrawal commits.
 */
import {
  describeHoldScope,
  describeHoldTarget,
  holdScopeFlags,
  INSTALL_HOLD_ID,
  keepingHolds,
  type AllowTarget,
  type Hold,
  type HoldAllow,
  type HoldChain,
  type Holds,
  type HoldScope,
  type HoldStart,
  type HoldTarget,
  type SetTarget,
} from '@archon/workflows/schemas/hold';
import type { HoldWithdrawal } from '@archon/workflows/resource-start-store';
import { HoldRefusedError } from '@archon/workflows/store';
import { codebaseProjectKey, readProjectsByKey } from './codebase-project-key';
import { getDatabase } from './connection';
import { nameTransaction } from './adapters/transaction-notes';
import { ensureItemInProject } from './items';
import { partOfClosureCte } from './item-priorities';
import { lockAdmission, type TransactionQuery } from './resource-slots';
import { toIsoTimestamp } from './timestamps';

interface ScopedRow {
  id: string;
  scope: 'project' | 'item';
  project_key: string;
  item_id: string | null;
  item_key: string | null;
  item_title: string | null;
  set_by: string;
  set_at: string | Date;
  reason: string | null;
}

type RunHoldRow = Pick<ScopedRow, 'id' | 'set_by' | 'set_at' | 'reason'> & {
  scope: 'run';
  run_id: string;
};

function scopeOf(
  row: ScopedRow,
  projects: Awaited<ReturnType<typeof readProjectsByKey>>
): Extract<HoldScope, { scope: 'project' | 'item' }> {
  const project = projects.get(row.project_key) ?? null;
  if (row.scope === 'project') return { scope: 'project', projectKey: row.project_key, project };
  return {
    scope: 'item',
    item: {
      id: String(row.item_id),
      projectKey: row.project_key,
      key: String(row.item_key),
      title: row.item_title,
    },
    project,
  };
}

const scopedColumns = (alias: string) =>
  `CAST(${alias}.id AS TEXT) AS id, ${alias}.scope, ${alias}.project_key, ${alias}.item_id, i.key AS item_key,
   i.title AS item_title, ${alias}.set_by, ${alias}.set_at, ${alias}.reason`;

/**
 * Every hold and every allow. An allow of the install hold counts only while the install hold
 * it excepted is the one set: by `set_id` when the allow recorded one. An allow without one (an
 * older binary wrote it) matches by `set_at`, and only an install hold that has no `set_id`
 * either: a hold this binary set is a set no such allow can have named.
 */
export async function readHolds(query: TransactionQuery): Promise<Holds> {
  const install = (
    await query<{
      set_by: string;
      set_at: string | Date;
      reason: string | null;
      set_id: string | null;
    }>('SELECT set_by, set_at, reason, set_id FROM remote_agent_install_hold WHERE id = $1', [
      INSTALL_HOLD_ID,
    ])
  ).rows[0];
  // One statement: every admission reads the holds under the install-wide lock.
  const scopedAndRun = await query<ScopedRow | RunHoldRow>(
    `SELECT ${scopedColumns('h')}, NULL AS run_id FROM remote_agent_holds h
       LEFT JOIN remote_agent_items i ON i.id = h.item_id
     UNION ALL
     SELECT set_id, 'run', NULL, NULL, NULL, NULL, set_by, set_at, reason, CAST(run_id AS TEXT)
       FROM remote_agent_run_holds
      ORDER BY set_at, id`
  );
  const allowed = await query<ScopedRow & { excepts_hold_id: string | null }>(
    `SELECT ${scopedColumns('a')}, a.excepts_hold_id FROM remote_agent_hold_allows a
       LEFT JOIN remote_agent_items i ON i.id = a.item_id
      WHERE a.excepts_hold_id IS NOT NULL
         OR (a.excepts_install_set_id IS NOT NULL
             AND a.excepts_install_set_id = (SELECT set_id FROM remote_agent_install_hold WHERE id = $1))
         OR (a.excepts_install_set_id IS NULL
             AND a.excepts_install_at = (
               SELECT set_at FROM remote_agent_install_hold WHERE id = $1 AND set_id IS NULL))
      ORDER BY a.set_at, a.id`,
    [INSTALL_HOLD_ID]
  );
  // A project or item scope says which registered project has its key now; read once, and only
  // when one is named.
  const projects: Awaited<ReturnType<typeof readProjectsByKey>> =
    allowed.rows.length > 0 || scopedAndRun.rows.some(row => row.scope !== 'run')
      ? await readProjectsByKey(query)
      : new Map();
  const holds: Hold[] = [
    ...(install
      ? [
          {
            id: INSTALL_HOLD_ID,
            target: { scope: 'install' as const },
            setBy: install.set_by,
            setAt: toIsoTimestamp(install.set_at),
            reason: install.reason,
            setId: install.set_id,
          },
        ]
      : []),
    // A scoped or run hold's id is new on each set, so it is its set id.
    ...scopedAndRun.rows.map(row => ({
      id: String(row.id),
      target:
        row.scope === 'run' ? { scope: row.scope, runId: row.run_id } : scopeOf(row, projects),
      setBy: row.set_by,
      setAt: toIsoTimestamp(row.set_at),
      reason: row.reason,
      setId: String(row.id),
    })),
  ];
  const byId = new Map(holds.map(hold => [hold.id, hold]));
  const allows: HoldAllow[] = allowed.rows.flatMap(row => {
    const excepts = byId.get(
      row.excepts_hold_id === null ? INSTALL_HOLD_ID : String(row.excepts_hold_id)
    );
    return excepts
      ? [
          {
            target: scopeOf(row, projects),
            setBy: row.set_by,
            setAt: toIsoTimestamp(row.set_at),
            reason: row.reason,
            excepts,
          },
        ]
      : [];
  });
  return { holds, allows };
}

/** The holds and allows, read once, and the holds that keep any start (`keepingHolds`). */
export interface HoldCover {
  holds: Holds;
  keeping(start: HoldStart): Promise<Hold[]>;
  /** The start's chain (`HoldChain`). */
  chain(start: HoldStart): Promise<HoldChain>;
}

/**
 * Read the holds under the caller's transaction and answer for any number of starts. With no
 * hold set nothing more is read; the project of a codebase and the items a start's item is
 * part of are read only when a hold or allow names a project or an item.
 */
export async function readHoldCover(query: TransactionQuery): Promise<HoldCover> {
  const holds = await readHolds(query);
  const targets = [...holds.holds.map(hold => hold.target), ...holds.allows.map(a => a.target)];
  const namesProject = targets.some(target => target.scope === 'project');
  const namesItem = targets.some(target => target.scope === 'item');
  const projects = new Map<string, Promise<string | null>>();
  let closure: Promise<Map<string, Set<string>>> | undefined;
  const chain = async (start: HoldStart): Promise<HoldChain> => {
    const byKey = namesItem && start.itemId == null && start.itemKey != null;
    let projectKey = start.projectKey ?? null;
    if (projectKey === null && (namesProject || byKey) && start.codebaseId) {
      const id = start.codebaseId;
      let read = projects.get(id);
      if (read === undefined) {
        read = codebaseProjectKey(query, id);
        projects.set(id, read);
      }
      projectKey = await read;
    }
    const itemId =
      start.itemId ??
      (byKey && projectKey !== null
        ? await findItemId(query, projectKey, String(start.itemKey))
        : null);
    if (!namesItem || itemId === null) return { projectKey, itemIds: new Set() };
    closure ??= readHoldItemChains(query);
    return { projectKey, itemIds: (await closure).get(itemId) ?? new Set() };
  };
  return {
    holds,
    chain,
    keeping: async start =>
      holds.holds.length === 0 ? [] : keepingHolds(holds, await chain(start)),
  };
}

/**
 * For each item on the chain of an item a hold or allow names, the named items on its chain:
 * itself when named, and those it is `part_of` (`partOfClosureCte`, the walk priority reads).
 */
async function readHoldItemChains(query: TransactionQuery): Promise<Map<string, Set<string>>> {
  const rows = await query<{ item_id: string; source_id: string }>(
    `WITH RECURSIVE ${partOfClosureCte(
      'held_items',
      `SELECT item_id FROM remote_agent_holds WHERE scope = 'item'
       UNION SELECT item_id FROM remote_agent_hold_allows WHERE scope = 'item'`
    )}
     SELECT item_id, source_id FROM held_items`
  );
  const chains = new Map<string, Set<string>>();
  for (const row of rows.rows) {
    const item = String(row.item_id);
    const sources = chains.get(item) ?? new Set<string>();
    sources.add(String(row.source_id));
    chains.set(item, sources);
  }
  return chains;
}

async function findItemId(
  query: TransactionQuery,
  projectKey: string,
  key: string
): Promise<string | null> {
  const found = (
    await query<{ id: string }>(
      'SELECT id FROM remote_agent_items WHERE project_key = $1 AND key = $2',
      [projectKey, key]
    )
  ).rows[0];
  return found ? String(found.id) : null;
}

/** The scope a target names, with the item written on first use when `write` is set. */
async function resolveTarget(
  query: TransactionQuery,
  target: AllowTarget,
  write: boolean
): Promise<{ projectKey: string; itemId: string | null } | null> {
  if (target.scope === 'project') return { projectKey: target.projectKey, itemId: null };
  const itemId = write
    ? await ensureItemInProject(query, target.projectKey, target.key)
    : await findItemId(query, target.projectKey, target.key);
  return itemId === null ? null : { projectKey: target.projectKey, itemId };
}

function sameScope(
  target: HoldScope | HoldAllow['target'],
  scope: { projectKey: string; itemId: string | null }
): boolean {
  if (scope.itemId !== null) return target.scope === 'item' && target.item.id === scope.itemId;
  return target.scope === 'project' && target.projectKey === scope.projectKey;
}

/** See `IResourceStartStore.setHold`. */
export async function setHold(input: {
  target: SetTarget;
  setBy: string;
  reason: string | null;
}): Promise<{ hold: Hold; alreadySet: boolean }> {
  return getDatabase().withTransaction(async query => {
    nameTransaction(query, 'hold.set');
    await lockAdmission(query);
    const { target } = input;
    if (target.scope === 'install') {
      const inserted = await query(
        'INSERT INTO remote_agent_install_hold (id, set_by, reason, set_id) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING',
        [INSTALL_HOLD_ID, input.setBy, input.reason, crypto.randomUUID()]
      );
      const hold = (await readHolds(query)).holds.find(entry => entry.id === INSTALL_HOLD_ID);
      if (!hold) throw new Error('The install hold was not recorded.');
      return { hold, alreadySet: inserted.rowCount !== 1 };
    }
    const scope = await resolveTarget(query, target, true);
    if (scope === null) throw new Error('The scope to hold or allow was not written.');
    const before = await readHolds(query);
    const existing = before.holds.find(hold => sameScope(hold.target, scope));
    if (existing) return { hold: existing, alreadySet: true };
    const allow = before.allows.find(entry => sameScope(entry.target, scope));
    if (allow)
      throw new HoldRefusedError(
        'allowed',
        `${describeHoldScope(allow.target)} is allowed through a broader hold; withdraw the allow first with holdWithdraw (on the CLI: \`archon hold withdraw ${holdScopeFlags(allow.target)}\`)`
      );
    const id = crypto.randomUUID();
    await query(
      `INSERT INTO remote_agent_holds (id, scope, project_key, item_id, set_by, reason)
         VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, target.scope, scope.projectKey, scope.itemId, input.setBy, input.reason]
    );
    const hold = (await readHolds(query)).holds.find(entry => entry.id === id);
    if (!hold) throw new Error('The hold was not recorded.');
    return { hold, alreadySet: false };
  });
}

/** See `IResourceStartStore.setRunHold`. */
export async function setRunHold(runId: string, reason: string): Promise<Hold> {
  return getDatabase().withTransaction(async query => {
    nameTransaction(query, 'hold.set_run');
    await lockAdmission(query);
    await query(
      `INSERT INTO remote_agent_run_holds (run_id, set_id, set_by, reason)
         VALUES ($1, $2, 'engine', $3) ON CONFLICT (run_id) DO NOTHING`,
      [runId, crypto.randomUUID(), reason]
    );
    const hold = (await readHolds(query)).holds.find(
      entry => entry.target.scope === 'run' && entry.target.runId === runId
    );
    if (!hold) throw new Error(`The hold on run ${runId} was not recorded.`);
    return hold;
  });
}

/** See `IResourceStartStore.allowHold`. */
export async function allowHold(input: {
  target: AllowTarget;
  setBy: string;
  reason: string | null;
}): Promise<{ allows: HoldAllow[]; alreadySet: boolean }> {
  return getDatabase().withTransaction(async query => {
    nameTransaction(query, 'hold.allow');
    await lockAdmission(query);
    const { target } = input;
    const scope = await resolveTarget(query, target, true);
    if (scope === null) throw new Error('The scope to hold or allow was not written.');
    const cover = await readHoldCover(query);
    const { holds, allows } = cover.holds;
    const held = holds.find(hold => sameScope(hold.target, scope));
    if (held)
      throw new HoldRefusedError(
        'held',
        `${describeHoldScope(held.target)} is held itself; withdraw its hold instead with holdWithdraw (on the CLI: \`archon hold withdraw ${holdScopeFlags(held.target)}\`)`
      );
    // What keeps the scope from above: its chain without itself, and without its own allows.
    const own = allows.filter(allow => sameScope(allow.target, scope));
    const chain = await cover.chain({ projectKey: scope.projectKey, itemId: scope.itemId });
    const above = new Set([...chain.itemIds].filter(id => id !== scope.itemId));
    const keeping = keepingHolds(
      { holds, allows: allows.filter(allow => !own.includes(allow)) },
      { projectKey: scope.projectKey, itemIds: above }
    );
    if (keeping.length === 0)
      throw new HoldRefusedError(
        'not_held',
        `No broader hold keeps ${describeHoldTarget(target, (await readProjectsByKey(query)).get(scope.projectKey) ?? null)}, so there is nothing to allow it through.`
      );
    const fresh = keeping.filter(hold => !own.some(allow => allow.excepts.id === hold.id));
    for (const hold of fresh) {
      const values = [
        crypto.randomUUID(),
        target.scope,
        scope.projectKey,
        scope.itemId,
        input.setBy,
        input.reason,
      ];
      if (hold.id === INSTALL_HOLD_ID)
        await query(
          `INSERT INTO remote_agent_hold_allows
             (id, scope, project_key, item_id, set_by, reason, excepts_install_at, excepts_install_set_id)
           SELECT $1, $2, $3, $4, $5, $6, set_at, set_id FROM remote_agent_install_hold WHERE id = $7`,
          [...values, INSTALL_HOLD_ID]
        );
      else
        await query(
          `INSERT INTO remote_agent_hold_allows
             (id, scope, project_key, item_id, set_by, reason, excepts_hold_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [...values, hold.id]
        );
    }
    const after = await readHolds(query);
    return {
      allows: after.allows.filter(allow => sameScope(allow.target, scope)),
      alreadySet: fresh.length === 0,
    };
  });
}

/** A run hold has no allows; only its own row goes, and only while it is the expected set. */
async function withdrawRunHold(
  query: TransactionQuery,
  holds: readonly Hold[],
  runId: string,
  expected: { setId: string } | undefined
): Promise<HoldWithdrawal> {
  const hold = holds.find(entry => entry.target.scope === 'run' && entry.target.runId === runId);
  if (!hold || (expected && hold.setId !== expected.setId)) return { withdrawn: null };
  await query('DELETE FROM remote_agent_run_holds WHERE run_id = $1 AND set_id = $2', [
    runId,
    hold.setId,
  ]);
  return { withdrawn: 'hold', hold, allows: [] };
}

/** See `IResourceStartStore.withdrawHold`. */
export async function withdrawHold(
  target: HoldTarget,
  expected?: { setId: string }
): Promise<HoldWithdrawal> {
  return getDatabase().withTransaction(async (query): Promise<HoldWithdrawal> => {
    nameTransaction(query, 'hold.withdraw');
    await lockAdmission(query);
    const { holds, allows } = await readHolds(query);
    if (target.scope === 'install') {
      const hold = holds.find(entry => entry.id === INSTALL_HOLD_ID);
      // A row an older binary set has no set id, so it is never the expected set: it stays.
      if (!hold || (expected && hold.setId !== expected.setId)) return { withdrawn: null };
      // Every allow of an install hold, also one an older binary's withdrawal left behind.
      await query('DELETE FROM remote_agent_hold_allows WHERE excepts_install_at IS NOT NULL');
      await query('DELETE FROM remote_agent_install_hold WHERE id = $1', [INSTALL_HOLD_ID]);
      return {
        withdrawn: 'hold',
        hold,
        allows: allows.filter(allow => allow.excepts.id === INSTALL_HOLD_ID),
      };
    }
    if (target.scope === 'run') return withdrawRunHold(query, holds, target.runId, expected);
    const scope = await resolveTarget(query, target, false);
    if (scope === null) return { withdrawn: null };
    const hold = holds.find(entry => sameScope(entry.target, scope));
    if (expected && hold?.setId !== expected.setId) return { withdrawn: null };
    if (hold) {
      // The allows go with the hold they except, so a hold set later covers their scopes again.
      await query('DELETE FROM remote_agent_hold_allows WHERE excepts_hold_id = $1', [hold.id]);
      await query('DELETE FROM remote_agent_holds WHERE id = $1', [hold.id]);
      return {
        withdrawn: 'hold',
        hold,
        allows: allows.filter(allow => allow.excepts.id === hold.id),
      };
    }
    const own = allows.filter(allow => sameScope(allow.target, scope));
    if (own.length === 0) return { withdrawn: null };
    await query(
      scope.itemId === null
        ? "DELETE FROM remote_agent_hold_allows WHERE scope = 'project' AND project_key = $1"
        : "DELETE FROM remote_agent_hold_allows WHERE scope = 'item' AND item_id = $1",
      [scope.itemId ?? scope.projectKey]
    );
    return { withdrawn: 'allow', allows: own };
  });
}

/** A read of the holds outside admission, from one read-only snapshot that waits on no writer. */
export function readHoldsNow<T>(read: (query: TransactionQuery) => Promise<T>): Promise<T> {
  return getDatabase().withTransaction(read, { readOnly: true });
}

export function listHolds(): Promise<Holds> {
  return readHoldsNow(readHolds);
}

/** See `IResourceStartStore.holdsKeeping`. */
export function holdsKeeping(start: HoldStart): Promise<Hold[]> {
  return readHoldsNow(async query => (await readHoldCover(query)).keeping(start));
}

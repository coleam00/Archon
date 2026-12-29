/**
 * Holds (`archon hold set|allow|withdraw`) as stored: the install hold in its own one-row table
 * (`remote_agent_install_hold`, which older binaries read too), holds on a project or item in
 * `remote_agent_holds`, allows in `remote_agent_hold_allows`, each naming the one hold it
 * excepts, the engine's run holds in `remote_agent_run_holds`, and conditions
 * (`archon hold set --until-item`) in `remote_agent_until_holds`. The rule that decides a
 * start is `keepingHolds`; this module reads its facts, a condition's judged on each read
 * (`readItemCondition`). A scope's own hold and its conditions are apart: a write that names a
 * scope means its own hold, and a condition is named by its set id. A run hold's occupancy is
 * read where a run's is (`liveRunHolderCondition`, `liveAdmissionRunsSql`).
 *
 * Every write takes `lockAdmission`, and every admission reads the holds under the same lock
 * (`readHoldCover`), so an admission and a hold write are ordered: none commits after a hold
 * that keeps it, and a start a hold turned back is pending again before the withdrawal commits.
 */
import {
  readItemCondition,
  type ConditionsOn,
  type ItemConditionRead,
} from '@archon/workflows/hold-condition';
import {
  describeConditionWithdrawals,
  describeHoldScope,
  describeHoldTarget,
  holdScopeFlags,
  INSTALL_HOLD_ID,
  keepingHolds,
  onChain,
  type AllowTarget,
  type Hold,
  type HoldAllow,
  type HoldChain,
  type Holds,
  type HoldScope,
  type HoldStart,
  type HoldTarget,
  type HoldUntil,
  type SetTarget,
} from '@archon/workflows/schemas/hold';
import type { HoldWithdrawal } from '@archon/workflows/resource-start-store';
import type { WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import { HoldRefusedError } from '@archon/workflows/store';
import { codebaseProjectKey, readProjectsByKey } from './codebase-project-key';
import { getDatabase } from './connection';
import { nameTransaction } from './adapters/transaction-notes';
import { ensureItemInProject } from './items';
import { partOfClosureCte } from './item-priorities';
import { lockAdmission, type TransactionQuery } from './resource-slots';
import { toIsoTimestamp } from './timestamps';
import { workOrderStoreOnce } from './work-order-store';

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

/** A condition's row: its item's columns as a hold's, and what it waits for. */
type UntilRow = Omit<ScopedRow, 'scope'> & {
  scope: 'until';
  until_kind: string;
  awaited_id: string | null;
  awaited_project_key: string | null;
  awaited_key: string | null;
  awaited_title: string | null;
};

/** A hold as stored: a condition says what it waits for, and nothing yet says whether it is so. */
type StoredHold = Omit<Hold, 'until'> & {
  until: { kind: 'item_landed'; item: WorkflowItem } | { kind: 'unreadable'; why: string } | null;
};
interface StoredHolds {
  holds: StoredHold[];
  allows: HoldAllow[];
}
/** A hold no condition ends: what a scope itself has set. */
type OwnHold = Hold & { until: null };
const isOwnHold = (hold: StoredHold): hold is OwnHold => hold.until === null;

function untilOf(row: UntilRow): NonNullable<StoredHold['until']> {
  if (row.until_kind !== 'item_landed')
    return {
      kind: 'unreadable',
      why: `this version of Archon does not know what a '${row.until_kind}' condition waits for`,
    };
  if (row.awaited_id === null || row.awaited_key === null || row.awaited_project_key === null)
    return { kind: 'unreadable', why: 'the awaited item could not be read' };
  return {
    kind: 'item_landed',
    item: {
      id: row.awaited_id,
      projectKey: row.awaited_project_key,
      key: row.awaited_key,
      title: row.awaited_title,
    },
  };
}

function scopeOf(
  row: ScopedRow | (Omit<ScopedRow, 'scope'> & { scope: 'until' }),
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

/** Every hold, its conditions judged now, and every allow. */
export async function readHolds(query: TransactionQuery): Promise<Holds> {
  const stored = await readStoredHolds(query);
  const judged = conditionJudge(query, stored, holdItemChains(query));
  return { holds: await judged(stored.holds), allows: stored.allows };
}

/**
 * Judges the conditions among the holds it is given; the others pass through and cost no read.
 * Each awaited item is judged once per judge, against every condition in `stored`.
 */
function conditionJudge(
  query: TransactionQuery,
  stored: StoredHolds,
  chains: HoldItemChains
): (holds: readonly StoredHold[]) => Promise<Hold[]> {
  const store = workOrderStoreOnce(query);
  const reads = new Map<string, Promise<ItemConditionRead>>();
  const judge = async (until: NonNullable<StoredHold['until']>): Promise<HoldUntil> => {
    const at = new Date().toISOString();
    if (until.kind === 'unreadable')
      return { kind: until.kind, read: { answer: 'not_yet', why: until.why, at } };
    const { id } = until.item;
    const reading =
      reads.get(id) ?? readItemCondition(store, conditionsOn(stored, chains), until.item);
    reads.set(id, reading);
    const { answer, why } = await reading;
    return { ...until, read: { answer, why, at } };
  };
  return async holds => {
    const judged: Hold[] = [];
    for (const hold of holds)
      judged.push(
        isOwnHold(hold) ? hold : { ...hold, until: hold.until && (await judge(hold.until)) }
      );
    return judged;
  };
}

/** The conditions that wait for an item to land, on the chain an admission of the item reads. */
const conditionsOn =
  ({ holds }: StoredHolds, chains: HoldItemChains): ConditionsOn =>
  async itemId => {
    const chain = (await chains()).get(itemId);
    return holds.flatMap(({ target, until }) =>
      target.scope === 'item' && until?.kind === 'item_landed' && chain?.has(target.item.id)
        ? [{ held: target.item, awaited: until.item }]
        : []
    );
  };

/**
 * Every hold and every allow, as stored. An allow of the install hold counts only while the
 * install hold it excepted is the one set: by `set_id` when the allow recorded one. An allow without one (an
 * older binary wrote it) matches by `set_at`, and only an install hold that has no `set_id`
 * either: a hold this binary set is a set no such allow can have named.
 */
async function readStoredHolds(query: TransactionQuery): Promise<StoredHolds> {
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
  const scopedAndRun = await query<ScopedRow | RunHoldRow | UntilRow>(
    `SELECT ${scopedColumns('h')}, NULL AS run_id, NULL AS until_kind, NULL AS awaited_id,
            NULL AS awaited_project_key, NULL AS awaited_key, NULL AS awaited_title
       FROM remote_agent_holds h
       LEFT JOIN remote_agent_items i ON i.id = h.item_id
     UNION ALL
     SELECT set_id, 'run', NULL, NULL, NULL, NULL, set_by, set_at, reason, CAST(run_id AS TEXT),
            NULL, NULL, NULL, NULL, NULL
       FROM remote_agent_run_holds
     UNION ALL
     SELECT CAST(u.id AS TEXT), 'until', i.project_key, u.item_id, i.key, i.title, u.set_by, u.set_at,
            u.reason, NULL, u.kind, CAST(a.id AS TEXT), a.project_key, a.key, a.title
       FROM remote_agent_until_holds u
       JOIN remote_agent_items i ON i.id = u.item_id
       LEFT JOIN remote_agent_items a ON a.id = u.awaited_item_id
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
  const holds: StoredHold[] = [
    ...(install
      ? [
          {
            id: INSTALL_HOLD_ID,
            target: { scope: 'install' as const },
            setBy: install.set_by,
            setAt: toIsoTimestamp(install.set_at),
            reason: install.reason,
            setId: install.set_id,
            until: null,
          },
        ]
      : []),
    // Every other hold's id is new on each set, so it is its set id.
    ...scopedAndRun.rows.map(row => ({
      id: String(row.id),
      target:
        row.scope === 'run' ? { scope: row.scope, runId: row.run_id } : scopeOf(row, projects),
      setBy: row.set_by,
      setAt: toIsoTimestamp(row.set_at),
      reason: row.reason,
      setId: String(row.id),
      until: row.scope === 'until' ? untilOf(row) : null,
    })),
  ];
  const byId = new Map(holds.filter(isOwnHold).map(hold => [hold.id, hold]));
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

/** The holds and allows, read once: the holds that keep any start (`keepingHolds`). */
export interface HoldCover {
  keeping(start: HoldStart): Promise<Hold[]>;
  /** The start's chain (`HoldChain`). */
  chain(start: HoldStart): Promise<HoldChain>;
}

/**
 * Read the holds under the caller's transaction and answer for any number of starts. With no
 * hold set nothing more is read; the project of a codebase and the items a start's item is
 * part of are read only when a hold or allow names a project or an item, and only the conditions
 * on the start's own chain are judged.
 */
export async function readHoldCover(query: TransactionQuery): Promise<HoldCover> {
  return coverOf(query, await readStoredHolds(query));
}

function coverOf(
  query: TransactionQuery,
  holds: StoredHolds,
  chains = holdItemChains(query)
): HoldCover {
  const judged = conditionJudge(query, holds, chains);
  const targets = [...holds.holds.map(hold => hold.target), ...holds.allows.map(a => a.target)];
  const namesProject = targets.some(target => target.scope === 'project');
  const namesItem = targets.some(target => target.scope === 'item');
  const projects = new Map<string, Promise<string | null>>();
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
    return { projectKey, itemIds: (await chains()).get(itemId) ?? new Set() };
  };
  return {
    chain,
    keeping: async start => {
      if (holds.holds.length === 0) return [];
      const startChain = await chain(start);
      const near = holds.holds.filter(hold => onChain(hold.target, startChain));
      return keepingHolds({ holds: await judged(near), allows: holds.allows }, startChain);
    },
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
       UNION SELECT item_id FROM remote_agent_until_holds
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

/** `readHoldItemChains`, read on first use and once. */
type HoldItemChains = () => ReturnType<typeof readHoldItemChains>;
function holdItemChains(query: TransactionQuery): HoldItemChains {
  let read: ReturnType<HoldItemChains> | undefined;
  return () => (read ??= readHoldItemChains(query));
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
      const hold = await readOwnHold(query, entry => entry.id === INSTALL_HOLD_ID);
      if (!hold) throw new Error('The install hold was not recorded.');
      return { hold, alreadySet: inserted.rowCount !== 1 };
    }
    const scope = await resolveTarget(query, target, true);
    if (scope === null) throw new Error('The scope to hold or allow was not written.');
    const before = await readStoredHolds(query);
    const existing = before.holds.filter(isOwnHold).find(hold => sameScope(hold.target, scope));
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
    const hold = await readOwnHold(query, entry => entry.id === id);
    if (!hold) throw new Error('The hold was not recorded.');
    return { hold, alreadySet: false };
  });
}

/** The hold a write has just set, read back. */
async function readOwnHold(
  query: TransactionQuery,
  is: (hold: OwnHold) => boolean
): Promise<Hold | undefined> {
  return (await readStoredHolds(query)).holds.filter(isOwnHold).find(is);
}

/** See `IResourceStartStore.setItemCondition`. */
export async function setItemCondition(input: {
  target: Extract<SetTarget, { scope: 'item' }>;
  awaitedKey: string;
  setBy: string;
  reason: string | null;
}): Promise<{ hold: Hold; alreadySet: boolean }> {
  return getDatabase().withTransaction(async query => {
    nameTransaction(query, 'hold.set_condition');
    await lockAdmission(query);
    const { target, awaitedKey } = input;
    // A person's hold may come before its item; an awaited key nothing has named is a typing
    // mistake that would hold the work for good.
    const awaitedId = await findItemId(query, target.projectKey, awaitedKey);
    if (awaitedId === null)
      throw new HoldRefusedError('unknown_item', `The project has no item '${awaitedKey}'.`);
    const itemId = await ensureItemInProject(query, target.projectKey, target.key);
    const id = crypto.randomUUID();
    const inserted = await query(
      `INSERT INTO remote_agent_until_holds (id, item_id, kind, awaited_item_id, set_by, reason)
         VALUES ($1, $2, 'item_landed', $3, $4, $5)
       ON CONFLICT (item_id, awaited_item_id) WHERE awaited_item_id IS NOT NULL DO NOTHING`,
      [id, itemId, awaitedId, input.setBy, input.reason]
    );
    const stored = await readStoredHolds(query);
    const condition = stored.holds.find(
      hold =>
        sameScope(hold.target, { projectKey: target.projectKey, itemId }) &&
        hold.until?.kind === 'item_landed' &&
        hold.until.item.id === awaitedId
    );
    if (condition?.until?.kind !== 'item_landed')
      throw new Error('The condition was not recorded.');
    const { item } = condition.until;
    const { loop, ...read } = await readItemCondition(
      workOrderStoreOnce(query),
      conditionsOn(stored, holdItemChains(query)),
      item
    );
    const alreadySet = inserted.rowCount !== 1;
    if (!alreadySet) {
      // Thrown, so the row is not written.
      if (loop)
        throw new HoldRefusedError(
          'waits_on_itself',
          `Item '${target.key}' cannot wait for '${awaitedKey}' to land, because items would wait on each other: ${read.why}. Nothing was set.`
        );
      if (read.answer === 'met')
        await query('DELETE FROM remote_agent_until_holds WHERE id = $1', [id]);
    }
    const until = { ...condition.until, read: { ...read, at: new Date().toISOString() } };
    return { hold: { ...condition, until }, alreadySet };
  });
}

/** See `IResourceStartStore.liftMetHolds`. */
export async function liftMetHolds(): Promise<Hold[]> {
  return getDatabase().withTransaction(async query => {
    nameTransaction(query, 'hold.lift_met');
    await lockAdmission(query);
    const met = (await readHolds(query)).holds.filter(hold => hold.until?.read.answer === 'met');
    for (const hold of met)
      await query('DELETE FROM remote_agent_until_holds WHERE id = $1', [hold.id]);
    return met;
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
    const hold = await readOwnHold(
      query,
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
    const stored = await readStoredHolds(query);
    const { allows } = stored;
    const held = stored.holds.filter(isOwnHold).find(hold => sameScope(hold.target, scope));
    if (held)
      throw new HoldRefusedError(
        'held',
        `${describeHoldScope(held.target)} is held itself; withdraw its hold instead with holdWithdraw (on the CLI: \`archon hold withdraw ${holdScopeFlags(held.target)}\`)`
      );
    // What keeps the scope from above: its chain without itself, and without its own allows.
    const own = allows.filter(allow => sameScope(allow.target, scope));
    const chains = holdItemChains(query);
    const chain = await coverOf(query, stored, chains).chain({
      projectKey: scope.projectKey,
      itemId: scope.itemId,
    });
    const above = new Set([...chain.itemIds].filter(id => id !== scope.itemId));
    const keeping = keepingHolds(
      {
        holds: await conditionJudge(query, stored, chains)(stored.holds),
        allows: allows.filter(allow => !own.includes(allow)),
      },
      { projectKey: scope.projectKey, itemIds: above }
    );
    if (keeping.length === 0)
      throw new HoldRefusedError(
        'not_held',
        `No broader hold keeps ${describeHoldTarget(target, (await readProjectsByKey(query)).get(scope.projectKey) ?? null)}, so there is nothing to allow it through.`
      );
    const conditions = keeping.filter(hold => hold.until !== null);
    if (conditions.length > 0)
      throw new HoldRefusedError(
        'conditional',
        `No allow lets work past a condition, so nothing was allowed. To start this work now, withdraw each condition, which lets everything it holds start: ${describeConditionWithdrawals(conditions)}`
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

/** Remove the scope's condition whose set id is `setId`; undefined when it has none. */
async function withdrawCondition(
  query: TransactionQuery,
  stored: StoredHolds,
  scope: { projectKey: string; itemId: string | null },
  setId: string
): Promise<HoldWithdrawal | undefined> {
  const conditions = stored.holds.filter(
    entry => !isOwnHold(entry) && entry.setId === setId && sameScope(entry.target, scope)
  );
  const [hold] = await conditionJudge(query, stored, holdItemChains(query))(conditions);
  if (hold === undefined) return undefined;
  await query('DELETE FROM remote_agent_until_holds WHERE id = $1', [hold.id]);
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
    const stored = await readStoredHolds(query);
    const { allows } = stored;
    const holds = stored.holds.filter(isOwnHold);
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
    const condition = expected && (await withdrawCondition(query, stored, scope, expected.setId));
    if (condition) return condition;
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

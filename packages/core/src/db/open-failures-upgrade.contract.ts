/**
 * What an upgrade to the stored end of a failure does to the failures already in a database, run
 * against a shipped SQLite vintage and a PostgreSQL database without the index: it ends those the
 * earlier rule had closed for good, leaves those that rule listed or only held back, and does so
 * once.
 */
import { expect } from 'bun:test';

export interface UpgradeDatabase {
  /** Run one statement, or read its rows. */
  query(sql: string): Promise<Record<string, unknown>[]>;
  /** Open the database with this build, applying its schema again. */
  upgrade(): Promise<void>;
}

interface SeededRun {
  workflow?: string;
  status?: string;
  metadata?: Record<string, unknown>;
  /** Seconds after the first run; runs of one second are told apart by the insertion or id order. */
  at?: number;
  /** In a project of its own; every other run is in none. */
  elsewhere?: true;
}

const observes = { observes_item: true };
const observerFailed: SeededRun = { metadata: { ...observes, run_failed: true } };
const launchFailed: SeededRun = { metadata: { stop_reason: { reason: 'launch_failed' } } };
const started: SeededRun = { workflow: 'other', status: 'running', at: 5 };

/** Each case: the failed run, what came after it on its item or ended that, and whether the upgrade ends it. */
const CASES: Record<
  string,
  {
    failed: SeededRun;
    after?: SeededRun;
    deletedAt?: number;
    /** The execution claim an end on the item saw the failed run with; null for none. */
    endSaw?: string | null;
    ends: boolean;
  }
> = {
  'a step a later step followed': { failed: {}, after: started, ends: true },
  'a step a step in the same second followed': {
    failed: {},
    after: { ...started, at: 0 },
    ends: true,
  },
  'a step whose later step was deleted': { failed: {}, deletedAt: 5, ends: true },
  'a step nothing followed': { failed: {}, ends: false },
  'a step an end on its item saw fail': { failed: {}, endSaw: null, ends: true },
  'a step resumed after the end that saw it': {
    failed: { metadata: { execution_claim: 'second' } },
    endSaw: 'first',
    ends: false,
  },
  'a step only an observing run followed': {
    failed: {},
    after: { ...started, metadata: observes },
    ends: false,
  },
  'an observing run its workflow ran again after': {
    failed: observerFailed,
    after: { ...started, workflow: 'build', metadata: observes },
    ends: true,
  },
  'an observing run another workflow followed': {
    failed: observerFailed,
    after: started,
    ends: false,
  },
  'a launch failure its workflow ran again after': {
    failed: launchFailed,
    after: { ...started, workflow: 'build' },
    ends: true,
  },
  'a launch failure another workflow followed': {
    failed: launchFailed,
    after: started,
    ends: false,
  },
  'an unknown outcome a later step followed': {
    failed: { metadata: { stop_reason: { reason: 'outcome_unknown' } } },
    after: started,
    ends: false,
  },
};

const failedOffItem: SeededRun = { metadata: { run_failed: true } };
const nextOffItem: SeededRun = { status: 'running', at: 5 };

/** As `CASES`, for a failed run on no item. Each case has a workflow of its own. */
const NO_ITEM_CASES: Record<string, Pick<(typeof CASES)[string], 'failed' | 'after' | 'ends'>> = {
  'a run on no item its workflow ran again after': {
    failed: failedOffItem,
    after: nextOffItem,
    ends: true,
  },
  'a run on no item one in the same second followed': {
    failed: failedOffItem,
    after: { ...nextOffItem, at: 0 },
    ends: true,
  },
  'a launch failure on no item its workflow ran again after': {
    failed: launchFailed,
    after: nextOffItem,
    ends: true,
  },
  'a run on no item nothing followed': { failed: failedOffItem, ends: false },
  'a run on no item another workflow followed': {
    failed: failedOffItem,
    after: { ...nextOffItem, workflow: 'other' },
    ends: false,
  },
  'a run on no item its workflow ran in another project after': {
    failed: failedOffItem,
    after: { ...nextOffItem, elsewhere: true },
    ends: false,
  },
  'an unknown outcome on no item its workflow ran again after': {
    failed: { metadata: { run_failed: true, stop_reason: { reason: 'outcome_unknown' } } },
    after: nextOffItem,
    ends: false,
  },
};

export async function expectOpenFailuresUpgrade(db: UpgradeDatabase): Promise<void> {
  const second = (at: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, at)).toISOString();
  const conversation = crypto.randomUUID();
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
     VALUES ('${conversation}', 'test', 'open-failures-upgrade')`
  );
  const project = crypto.randomUUID();
  await db.query(
    `INSERT INTO remote_agent_codebases (id, name, default_cwd)
     VALUES ('${project}', 'open-failures-upgrade', '/open-failures-upgrade')`
  );
  // Ids rise in insertion order, so a tie within a second breaks the same way on both databases.
  let runs = 0;
  const insertRun = async (itemId: string | null, run: SeededRun): Promise<string> => {
    runs += 1;
    const id = `00000000-0000-4000-8000-${String(runs).padStart(12, '0')}`;
    await db.query(
      `INSERT INTO remote_agent_workflow_runs
         (id, conversation_id, codebase_id, workflow_name, user_message, status, item_id, metadata, started_at)
       VALUES ('${id}', '${conversation}', ${run.elsewhere ? `'${project}'` : 'NULL'}, '${run.workflow ?? 'build'}', '',
         '${run.status ?? 'failed'}', ${itemId === null ? 'NULL' : `'${itemId}'`}, '${JSON.stringify(run.metadata ?? {})}',
         '${second(run.at ?? 0)}')`
    );
    return id;
  };
  const seeded = new Map<string, { runId: string; itemId: string | null }>();
  for (const [name, { failed, after, deletedAt, endSaw }] of Object.entries(CASES)) {
    const itemId = crypto.randomUUID();
    await db.query(
      `INSERT INTO remote_agent_items (id, project_key, key, moved_on_at)
       VALUES ('${itemId}', 'acme/web', '${name}', ${deletedAt === undefined ? 'NULL' : `'${second(deletedAt)}'`})`
    );
    const runId = await insertRun(itemId, failed);
    seeded.set(name, { runId, itemId });
    if (endSaw !== undefined) {
      await db.query(
        `INSERT INTO remote_agent_item_ends (id, item_id, reason, via)
         VALUES ('end-${runId}', '${itemId}', 'Not needed.', 'cli')`
      );
      await db.query(
        `INSERT INTO remote_agent_item_end_runs (end_id, run_id, execution_claim)
         VALUES ('end-${runId}', '${runId}', ${endSaw === null ? 'NULL' : `'${endSaw}'`})`
      );
    }
    if (after !== undefined) await insertRun(itemId, after);
  }
  for (const [workflow, { failed, after }] of Object.entries(NO_ITEM_CASES)) {
    seeded.set(workflow, {
      runId: await insertRun(null, { workflow, ...failed }),
      itemId: null,
    });
    if (after !== undefined) await insertRun(null, { workflow, ...after });
  }
  const ended = async (): Promise<string[]> => {
    const rows = await db.query('SELECT id, metadata FROM remote_agent_workflow_runs');
    const marked = new Set(
      rows.flatMap(({ id, metadata }) => {
        const read = (typeof metadata === 'string' ? JSON.parse(metadata) : metadata) as Record<
          string,
          unknown
        >;
        return read.run_failed === false ? [String(id)] : [];
      })
    );
    return [...seeded].flatMap(([name, { runId }]) => (marked.has(runId) ? [name] : []));
  };

  const expected = Object.entries({ ...CASES, ...NO_ITEM_CASES }).flatMap(([name, { ends }]) =>
    ends ? [name] : []
  );
  await db.upgrade();
  expect(await ended()).toEqual(expected);

  // A run that starts later ends nothing under the current rule, so a later upgrade marks nothing.
  const open = seeded.get('a step nothing followed');
  await insertRun(open?.itemId ?? '', { ...started, at: 9 });
  await insertRun(null, { ...nextOffItem, workflow: 'a run on no item nothing followed', at: 9 });
  await db.upgrade();
  expect(await ended()).toEqual(expected);
}

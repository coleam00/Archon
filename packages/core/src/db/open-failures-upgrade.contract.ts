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

export async function expectOpenFailuresUpgrade(db: UpgradeDatabase): Promise<void> {
  const second = (at: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, at)).toISOString();
  const conversation = crypto.randomUUID();
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
     VALUES ('${conversation}', 'test', 'open-failures-upgrade')`
  );
  // Ids rise in insertion order, so a tie within a second breaks the same way on both databases.
  let runs = 0;
  const insertRun = async (itemId: string, run: SeededRun): Promise<string> => {
    runs += 1;
    const id = `00000000-0000-4000-8000-${String(runs).padStart(12, '0')}`;
    await db.query(
      `INSERT INTO remote_agent_workflow_runs
         (id, conversation_id, workflow_name, user_message, status, item_id, metadata, started_at)
       VALUES ('${id}', '${conversation}', '${run.workflow ?? 'build'}', '',
         '${run.status ?? 'failed'}', '${itemId}', '${JSON.stringify(run.metadata ?? {})}',
         '${second(run.at ?? 0)}')`
    );
    return id;
  };
  const seeded = new Map<string, { runId: string; itemId: string }>();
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

  const expected = Object.keys(CASES).filter(name => CASES[name]?.ends);
  await db.upgrade();
  expect(await ended()).toEqual(expected);

  // A step that starts later ends nothing under the current rule, so a later upgrade marks nothing.
  const open = seeded.get('a step nothing followed');
  await insertRun(open?.itemId ?? '', { ...started, at: 9 });
  await db.upgrade();
  expect(await ended()).toEqual(expected);
}

// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getLogLevel, setLogLevel, setLogSink } from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';
// Not on the package's public surface: a test hook for the level `setLogLevel` pinned.
import { resetLogLevelOverride } from '@archon/paths/logger';
import { SLOW_READ_MS, timedRead } from './slow-read';
import { SqliteAdapter } from './sqlite';

const trackTempRoot = trackTempRoots();
let lines: string[] = [];
let previousLevel = '';

/**
 * The logger's sink, with the level this module's line needs. Both are explicit because a
 * developer's `LOG_LEVEL` would otherwise decide whether these tests can see anything.
 */
beforeEach(() => {
  lines = [];
  previousLevel = getLogLevel();
  setLogLevel('warn');
  setLogSink(line => lines.push(line));
});

afterEach(() => {
  setLogSink(undefined);
  resetLogLevelOverride();
  setLogLevel(previousLevel);
  resetLogLevelOverride();
});

/** The records written during the current test. */
function written(): Record<string, unknown>[] {
  return lines.map(line => JSON.parse(line) as Record<string, unknown>);
}

/** A clock the test moves from inside the read, so a slow read needs no sleep. */
function frozenClock(): { advance: (ms: number) => void; restore: () => void } {
  let now = 1_000;
  const spy = spyOn(performance, 'now').mockImplementation(() => now);
  return {
    advance: (ms: number) => {
      now += ms;
    },
    restore: () => spy.mockRestore(),
  };
}

/**
 * Runs `run` with the clock advancing `ms` per `performance.now()` call, so a timed statement
 * measures exactly `ms` and an untimed one never reads the clock at all.
 */
async function withClock<T>(
  ms: number,
  run: () => Promise<T>
): Promise<{ lines: Record<string, unknown>[]; result: T }> {
  const before = lines.length;
  let now = 1_000;
  const spy = spyOn(performance, 'now').mockImplementation(() => {
    const value = now;
    now += ms;
    return value;
  });
  try {
    const result = await run();
    return { lines: written().slice(before), result };
  } finally {
    spy.mockRestore();
  }
}

describe('the slow-read log', () => {
  test('says nothing about a read that took the time a console read should', () => {
    const clock = frozenClock();
    try {
      timedRead('SELECT 1', () => {
        clock.advance(SLOW_READ_MS);
        return 'value';
      });
      expect(written()).toEqual([]);
    } finally {
      clock.restore();
    }
  });

  test('names a read the moment it passes the threshold, not a millisecond before', () => {
    const clock = frozenClock();
    try {
      timedRead('SELECT r.* FROM remote_agent_workflow_runs r', () => {
        clock.advance(SLOW_READ_MS + 0.5);
        return 'value';
      });
      expect(written()).toEqual([
        expect.objectContaining({
          level: 40,
          module: 'db.sqlite',
          msg: 'db.sqlite_slow_read',
          ms: 51,
          sql: 'SELECT r.* FROM remote_agent_workflow_runs r',
        }),
      ]);
    } finally {
      clock.restore();
    }
  });

  test('cuts a long statement rather than logging it whole', () => {
    const clock = frozenClock();
    try {
      timedRead(`SELECT ${'x'.repeat(400)} FROM t`, () => {
        clock.advance(60);
        return 'value';
      });
      expect(String(written()[0]?.sql)).toHaveLength(300);
    } finally {
      clock.restore();
    }
  });

  test('passes a value through and rethrows a failure unchanged', () => {
    const failure = new Error('read failed');
    expect(timedRead('SELECT 1', () => 'value')).toBe('value');
    expect(() =>
      timedRead('SELECT 1', () => {
        throw failure;
      })
    ).toThrow(failure);
  });
});

describe('which statements the adapter times', () => {
  let adapter: SqliteAdapter;

  /** A scratch database with one read and one write, opened before any clock is mocked. */
  beforeEach(async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-slow-read-')));
    adapter = new SqliteAdapter(join(root, 'scratch.db'));
    await adapter.query('CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT)');
    await adapter.query("INSERT INTO t (value) VALUES ('a')");
    await adapter.query('CREATE TABLE copied (value TEXT)');
  });

  afterEach(async () => {
    await adapter.close();
  });

  test('times a read, which is what the line is for', async () => {
    const { lines: during } = await withClock(50.1, () => adapter.query('SELECT id FROM t'));
    expect(during).toEqual([
      expect.objectContaining({
        level: 40,
        module: 'db.sqlite',
        msg: 'db.sqlite_slow_read',
        sql: 'SELECT id FROM t',
      }),
    ]);
  });

  test('does not time the insert that returns rows, though it answers like a read', async () => {
    const { lines: during, result } = await withClock(500, () =>
      adapter.query<{ id: number }>("INSERT INTO t (value) VALUES ('b') RETURNING id")
    );
    expect(during).toEqual([]);
    expect(result.rows).toHaveLength(1);
  });

  test('does not time the write a WITH clause leads, and reports what it changed', async () => {
    // The shape `insertItemEnd` runs: a CTE in front of an insert.
    const returning = await withClock(500, () =>
      adapter.query<{ value: string }>(
        `WITH tree(id) AS (SELECT id FROM t)
         INSERT INTO copied (value) SELECT CAST(id AS TEXT) FROM tree RETURNING value`
      )
    );
    expect(returning.lines).toEqual([]);
    expect(returning.result.rows.length).toBeGreaterThan(0);

    const changes = await withClock(500, () =>
      adapter.query(
        `WITH tree(id) AS (SELECT id FROM t)
         DELETE FROM copied WHERE value IN (SELECT CAST(id AS TEXT) FROM tree)`
      )
    );
    // The write itself is not a line. What a bare write does read is the change count bun reports,
    // and that statement is a read like any other, so it is the one line here.
    expect(changes.lines).toEqual([
      expect.objectContaining({ msg: 'db.sqlite_slow_read', sql: 'SELECT changes() AS count' }),
    ]);
    expect(changes.result.rowCount).toBe(returning.result.rows.length);
  });

  test('times the read a WITH clause leads, which is what most console reads look like', async () => {
    const { lines: during } = await withClock(50.1, () =>
      adapter.query('WITH ids AS (SELECT id FROM t) SELECT id FROM ids')
    );
    expect(during).toEqual([
      expect.objectContaining({
        msg: 'db.sqlite_slow_read',
        sql: 'WITH ids AS (SELECT id FROM t) SELECT id FROM ids',
      }),
    ]);
  });

  test('times the pragma reads the startup path runs', async () => {
    const { lines: during } = await withClock(50.1, () => adapter.query("PRAGMA table_info('t')"));
    expect(during).toEqual([
      expect.objectContaining({ msg: 'db.sqlite_slow_read', sql: "PRAGMA table_info('t')" }),
    ]);
  });

  test('times the transaction query on a read and not on a write', async () => {
    const { lines: during } = await withClock(50.1, () =>
      adapter.withTransaction(async query => {
        await query('SELECT id FROM t');
        await query("INSERT INTO t (value) VALUES ('c') RETURNING id");
      })
    );
    // `BEGIN` and `COMMIT` are writes too, so the one read is the only line.
    expect(during).toEqual([
      expect.objectContaining({ msg: 'db.sqlite_slow_read', sql: 'SELECT id FROM t' }),
    ]);
  });

  test('holds the threshold at 50 ms, not a tenth of a millisecond more', async () => {
    // The constant itself is the guard: a read of exactly the threshold writes nothing, and a
    // tenth over it does.
    const atThreshold = await withClock(SLOW_READ_MS, () => adapter.query('SELECT id FROM t'));
    expect(atThreshold.lines).toEqual([]);
    const overThreshold = await withClock(SLOW_READ_MS + 0.1, () =>
      adapter.query('SELECT id FROM t')
    );
    expect(overThreshold.lines).toHaveLength(1);
  });
});

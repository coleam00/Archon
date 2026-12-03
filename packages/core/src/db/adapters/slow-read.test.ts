// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getLogLevel, setLogLevel, setLogSink } from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';
// Not on the package's public surface: a test hook for the level `setLogLevel` pinned.
import { resetLogLevelOverride } from '@archon/paths/logger';
import { SLOW_READ_MS, timedRead } from './slow-read';
import { prepareAll, prepareAllRead, prepareGet } from './sqlite-statements';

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

/** Every record written during `run`. */
function logged(run: () => void): Record<string, unknown>[] {
  const before = lines.length;
  run();
  return lines.slice(before).map(line => JSON.parse(line) as Record<string, unknown>);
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

describe('the slow-read log', () => {
  test('says nothing about a read that took the time a console read should', () => {
    const clock = frozenClock();
    try {
      expect(
        logged(() =>
          timedRead('SELECT 1', () => {
            clock.advance(SLOW_READ_MS);
            return 'value';
          })
        )
      ).toHaveLength(0);
    } finally {
      clock.restore();
    }
  });

  test('names a read the moment it passes the threshold, not a millisecond before', () => {
    const clock = frozenClock();
    try {
      expect(
        logged(() =>
          timedRead('SELECT r.* FROM remote_agent_workflow_runs r', () => {
            clock.advance(SLOW_READ_MS + 0.5);
            return 'value';
          })
        )
      ).toEqual([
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
      const [line] = logged(() =>
        timedRead(`SELECT ${'x'.repeat(400)} FROM t`, () => {
          clock.advance(60);
          return 'value';
        })
      );
      expect(String(line?.sql)).toHaveLength(300);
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
  let db: Database;

  beforeEach(async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-slow-read-')));
    db = new Database(join(root, 'scratch.db'));
  });

  afterEach(() => {
    db.close();
  });

  test('a read is timed and a write is not, though both prepare the same way', () => {
    db.run('CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT)');
    // Every `performance.now()` call moves the clock on, so any statement that is timed
    // measures as slow. What decides the log line is whether a call site is timed at all.
    let now = 1_000;
    const clock = spyOn(performance, 'now').mockImplementation(() => (now += 60));
    try {
      const reads = logged(() => prepareAllRead<{ id: number }>(db, 'SELECT id FROM t'));
      expect(reads).toEqual([
        expect.objectContaining({ msg: 'db.sqlite_slow_read', sql: 'SELECT id FROM t' }),
      ]);
      // `INSERT … RETURNING` prepares with `.all()` exactly as a read does, and the console's
      // log is about reads: a slow insert must not report itself as one.
      expect(
        logged(() =>
          prepareAll<{ id: number }>(db, "INSERT INTO t (value) VALUES ('a') RETURNING id")
        )
      ).toEqual([]);
      expect(logged(() => prepareGet<{ id: number }>(db, 'SELECT id FROM t'))).toEqual([
        expect.objectContaining({ msg: 'db.sqlite_slow_read', sql: 'SELECT id FROM t' }),
      ]);
    } finally {
      clock.mockRestore();
    }
  });
});

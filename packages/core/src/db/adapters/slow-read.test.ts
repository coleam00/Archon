import { describe, expect, spyOn, test } from 'bun:test';
import { logSlowRead, SLOW_READ_MS, timedRead } from './slow-read';

/** Every JSON log line written while `run` runs, as records. */
function logged(run: () => void): Record<string, unknown>[] {
  const output = spyOn(process.stdout, 'write').mockImplementation(() => true);
  try {
    run();
    return output.mock.calls.map(call => JSON.parse(String(call[0])) as Record<string, unknown>);
  } finally {
    output.mockRestore();
  }
}

describe('the slow-read log', () => {
  test('says nothing about a read that took the time a console read should', () => {
    expect(logged(() => logSlowRead('SELECT 1', SLOW_READ_MS))).toHaveLength(0);
  });

  test('names a read over the threshold with its duration', () => {
    const lines = logged(() => logSlowRead('SELECT r.* FROM remote_agent_workflow_runs r', 61.4));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      msg: 'db.sqlite_slow_read',
      ms: 61,
      sql: 'SELECT r.* FROM remote_agent_workflow_runs r',
    });
  });

  test('cuts a long statement rather than logging it whole', () => {
    const lines = logged(() => logSlowRead(`SELECT ${'x'.repeat(400)} FROM t`, 60));
    expect(String(lines[0]?.sql)).toHaveLength(300);
  });

  test('measures the read it wraps, and logs only the slow one', () => {
    const now = spyOn(performance, 'now');
    try {
      now.mockReturnValueOnce(1_000).mockReturnValueOnce(1_004);
      let fast: string | undefined;
      expect(logged(() => (fast = timedRead('SELECT fast', () => 'value')))).toHaveLength(0);
      expect(fast).toBe('value');

      now.mockReturnValueOnce(1_000).mockReturnValueOnce(1_090);
      const lines = logged(() => timedRead('SELECT slow', () => 'value'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ msg: 'db.sqlite_slow_read', ms: 90 });
    } finally {
      now.mockRestore();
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

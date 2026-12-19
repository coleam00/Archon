import { describe, expect, test } from 'bun:test';
import type { SettledOutcome } from '@archon/core/workflows/continuation-outcome';
import { signalContinuationText } from './continuation-text';

const runId = 'run-1';
const text = (outcome: SettledOutcome): string => signalContinuationText(outcome);

describe("a signal's continuation that did not succeed", () => {
  test('a continuation a wake retries keeps the wake hint', () => {
    expect(text({ runId, kind: 'unavailable', reason: 'locked' })).toContain(
      'The signal stands; `archon workflow wake` retries the continuation.'
    );
  });

  test('a run the continuation ended failed is sent to get and resume, not to a wake', () => {
    const line = text({ runId, kind: 'accepted', status: 'failed', error: 'boom' });
    expect(line).toContain('The signal stands');
    expect(line).toContain('`archon workflow get run-1`');
    expect(line).toContain('`archon workflow resume --run run-1`');
    expect(line).not.toContain('workflow wake');
  });

  test('a failed continuation, which may or may not have failed the run, points at its state', () => {
    const line = text({ runId, kind: 'failed', error: 'outcome unknown' });
    expect(line).toContain('The signal stands');
    expect(line).toContain('`archon workflow get run-1`');
    expect(line).toContain('`archon workflow resume --run run-1`');
    expect(line).not.toContain('retries');
  });
});

describe('a signal on a host that wakes no runs', () => {
  test("names the install's wakers from the result, not a list of its own", () => {
    const line = signalContinuationText({
      runId,
      kind: 'not_scheduled',
      wakeWith: ['archon workflow wake schedule install'],
    });
    expect(line).toContain('this host wakes no runs');
    expect(line).toContain('archon workflow wake schedule install');
    expect(line).not.toContain('or a server');
  });
});

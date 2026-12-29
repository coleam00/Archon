import { expect, test } from 'bun:test';
import { makeRun } from './engine-contract-fixtures';
import { runStartsAgainLines } from './run-failed-text';
import type { WorkflowRun } from './schemas/workflow-run';
import { OUTCOME_UNKNOWN_STOP_METADATA } from './unknown-outcome';

const RESTART = 'start it again from its record: archon workflow restart --run run-9';
const RESUME = 'archon workflow resume --run run-9';

test.each<[string, Partial<WorkflowRun>, string[]]>([
  ['failed in a checkout', {}, [RESTART, `or resume it: ${RESUME}`]],
  ['failed without a checkout', { working_path: null }, [RESTART]],
  ['cancelled, which no resume takes', { status: 'cancelled' }, [RESTART]],
  [
    'with an unknown outcome, which a restart would run twice',
    { metadata: OUTCOME_UNKNOWN_STOP_METADATA },
    [`check what it did, then resume it with ${RESUME}`],
  ],
])('what starts a run again that %s', (_name, over, lines) => {
  expect(runStartsAgainLines(makeRun({ id: 'run-9', status: 'failed', ...over }))).toEqual(lines);
});

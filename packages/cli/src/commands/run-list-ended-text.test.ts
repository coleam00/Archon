import { expect, test } from 'bun:test';
import type { EndedRun, EndedRunList } from '@archon/workflows/run-ended-list';
import { operationTextStore } from '../test-support/operation-text-store';
import { RUN_LIST_ENDED_TEXT } from './run-list-ended-text';

const run = (over: Partial<EndedRun>): EndedRun => ({
  id: 'run-1',
  workflow: 'build',
  pack: null,
  status: 'failed',
  outcome: null,
  startedAt: '2026-12-01T10:00:00.000Z',
  completedAt: '2026-12-01T11:00:00.000Z',
  cancelledByNode: null,
  project: { id: 'cb-1', name: 'web', key: 'acme/web' },
  item: null,
  parentRunId: null,
  ...over,
});
const text = (over: Partial<EndedRunList>): Promise<string> =>
  RUN_LIST_ENDED_TEXT.runListEnded.text(
    {
      since: '2026-11-28T00:00:00.000Z',
      ending: { kind: 'failed' },
      runs: [],
      total: 0,
      namedOutcomes: [],
      degraded: [],
      ...over,
    },
    operationTextStore()
  );

test('the failed list says why each run failed, what it does not show and what it does not judge', async () => {
  expect(
    await text({
      runs: [
        run({
          item: { key: 'issue-7', title: 'Dark mode', pullRequest: null },
          reason: ['exit 2: tsc\nline two'],
        }),
        run({ id: 'run-2', parentRunId: 'run-1', reason: [], completedAt: null, project: null }),
      ],
      degraded: [{ type: 'degraded', reason: 'run_unreadable', runId: 'run-3' }],
      total: 40,
      refusedTotal: 2,
      namedOutcomes: [
        { outcome: 'approve', runs: 3 },
        { outcome: 'replan', runs: 2 },
      ],
    })
  ).toBe(`Runs that failed, ended since 2026-11-28T00:00Z: 3 of 40

run-1  build  failed
  ended 2026-12-01T11:00Z
  project web
  item issue-7: Dark mode
  exit 2: tsc
  line two

run-2  build  failed
  end time not recorded, started 2026-12-01T10:00Z
  sub-run of run-1
  no reason recorded

Starts refused in this time: 0 of 2

Could not be read: run-3
Not shown: 37 run(s) and 2 refused start(s). Raise --limit, or narrow the time with --since and --until.
Not judged: 5 run(s) completed with a named outcome (approve 3, replan 2). List one with --outcome <name> in place of --failed.`);
});

test('an empty failed list still says that named outcomes are not judged', async () => {
  expect(await text({})).toContain('Not judged: runs that complete with a named outcome');
});

test('a named outcome nothing completed with shows the names that something did', async () => {
  const listed = await text({
    ending: { kind: 'named', outcome: 'replann' },
    namedOutcomes: [{ outcome: 'replan', runs: 2 }],
  });
  expect(listed).toContain("completed with the named outcome 'replann'");
  expect(listed).toContain('Named outcomes in this time: replan 2');
  expect(listed).not.toContain('Not judged');
});

test('the note of a list is printed', async () => {
  const note = 'Boolean outcomes are not included.';
  expect(await text({ ending: { kind: 'named', outcome: 'failed' }, note })).toEndWith(note);
});

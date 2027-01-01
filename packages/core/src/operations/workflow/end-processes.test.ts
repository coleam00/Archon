// @archon-test-isolated
import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentProcessOwner } from '@archon/paths/process-owner';
import * as processTable from '@archon/paths/process-table';
import { trackTempRoots } from '@archon/paths/test-utils';
import { leftoverProcessesPath } from '../../services/leftover-processes';
import { TERMINATION_GRACE_MS } from '../../services/run-stop-bounds';
import {
  createWorkflowOperations,
  makePausedRun,
  mockGetWorkflowRun,
  operationsDeps,
  operator,
  store,
} from './test-harness';

// What ends a real process, and refuses one before any signal, is in `run-end-processes.conformance.ts`.

const RUN = '11111111-1111-4111-8111-111111111111';
const PID = 4242;
const trackTempRoot = trackTempRoots();
const savedHome = process.env.ARCHON_HOME;
beforeEach(() => {
  process.env.ARCHON_HOME = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-end-processes-')));
});
afterEach(() => {
  process.env.ARCHON_HOME = savedHome;
  setSystemTime();
  mock.restore();
});

test('a process that takes the id over after SIGTERM does not get the SIGKILL', async () => {
  const run = makePausedRun({ id: RUN, status: 'completed', metadata: {} });
  mockGetWorkflowRun.mockImplementation(async () => run);
  const listed = {
    pid: PID,
    start: 'listed',
    startedAt: '2027-01-01T00:00:00.000Z',
    cwd: null,
  };
  const searchedAt = new Date().toISOString();
  writeFileSync(
    leftoverProcessesPath(),
    JSON.stringify({
      host: currentProcessOwner.host,
      searchedAt,
      processes: [{ ...listed, runId: RUN, command: 'server' }],
    })
  );

  /** Who has the id now, and each signal sent to it. */
  let holder = listed.start;
  const signals: unknown[] = [];
  spyOn(processTable, 'readOwnProcesses').mockImplementation(() => [
    { ...listed, start: holder, parentPid: 1, args: ['server'], env: { WORKFLOW_ID: RUN } },
  ]);
  spyOn(processTable, 'isPidRunning').mockImplementation(() => true);
  spyOn(processTable, 'isSameProcess').mockImplementation(({ start }) => {
    const same = start === holder;
    // The last look of the grace period still sees the listed process; then the id passes on.
    if (signals.length > 0 && same) {
      setSystemTime(Date.now() + TERMINATION_GRACE_MS);
      holder = 'replacement';
    }
    return same;
  });
  spyOn(process, 'kill').mockImplementation((pid, signal) => {
    signals.push([pid, signal, holder]);
    return true;
  });

  const operations = createWorkflowOperations({
    ...operationsDeps,
    store: { ...store, getWorkflowRunsByIds: async () => [run] },
  });
  expect(await operations.endRunProcesses(RUN, undefined, operator)).toEqual([
    { pid: PID, outcome: 'ended' },
  ]);
  expect(signals).toEqual([[PID, 'SIGTERM', 'listed']]);
});

// @archon-test-isolated
import { describe, expect, it, mock, spyOn } from 'bun:test';
import * as processTools from '@archon/paths/plugin-process';
import * as liveOwner from './run-live-owner';
import {
  cancelWorkflow,
  makePausedRun,
  mockGetWorkflowRun,
  mockCancelWorkflowRun,
  mockRequestDetachedRunStop,
  mockSetRunHold,
  operator,
  CancelRefusedError,
} from '../operations/workflow/test-harness';
import { DetachedRunOwnerUnavailableError, requestDetachedRunStop } from './run-owner-stop';

async function rejectionFrom(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('Expected the command to reject');
}

describe('detached run control', () => {
  it('fails explicitly when no live owner is reachable', async () => {
    const runId = `missing-${crypto.randomUUID()}`;
    const error = await rejectionFrom(() => requestDetachedRunStop(runId));
    expect(error).toBeInstanceOf(DetachedRunOwnerUnavailableError);
  });
});

const posix = process.platform === 'win32' ? it.skip : it;
posix.each(['inspection failure', 'surviving group', 'surviving owner'] as const)(
  'a prepared stop with %s holds the run, or refuses while its owner lives',
  async mode => {
    const ownerPid = 100000000;
    const nodePgid = ownerPid + 1;
    const release = mock(() => undefined);
    const lease = spyOn(liveOwner, 'requestRunLiveOwnerStop').mockResolvedValue({
      pid: ownerPid,
      windowsJob: undefined,
      commit: async () => ({
        groups: [{ pgid: nodePgid, leaderReaped: false }],
        warnings: [],
      }),
      isLive: () => true,
      release,
    });
    const signals = spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 0 && mode !== 'surviving owner')
        throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      return true;
    });
    const inspect = spyOn(processTools, 'inspectProcessGroups').mockImplementation(async groups => {
      expect(groups).toEqual([ownerPid, nodePgid]);
      if (mode === 'inspection failure') throw new Error('fixture ps failure');
      return [nodePgid];
    });
    mockGetWorkflowRun.mockResolvedValue(makePausedRun({ status: 'running' }));
    mockCancelWorkflowRun.mockClear();
    mockSetRunHold.mockClear();
    mockRequestDetachedRunStop.mockImplementation(requestDetachedRunStop);
    try {
      if (mode === 'surviving owner') {
        const error = await rejectionFrom(() => cancelWorkflow('run-1', operator));
        expect(error).toBeInstanceOf(CancelRefusedError);
        expect(error).toMatchObject({ reason: 'not_stopped' });
        expect(mockSetRunHold).not.toHaveBeenCalled();
        expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
      } else {
        expect(await cancelWorkflow('run-1', operator)).toMatchObject({ kind: 'stopped' });
        const reason = mockSetRunHold.mock.calls[0]?.[1];
        expect(reason).toContain(`process group ${String(nodePgid)}`);
        if (mode === 'inspection failure') expect(reason).toContain('fixture ps failure');
        expect(mockSetRunHold.mock.invocationCallOrder[0]).toBeLessThan(
          mockCancelWorkflowRun.mock.invocationCallOrder[0] ?? 0
        );
      }
      expect(signals.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([
        [-ownerPid, 'SIGKILL'],
      ]);
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      lease.mockRestore();
      signals.mockRestore();
      inspect.mockRestore();
    }
  }
);

import {
  mockLookupWorkflowRun,
  mockWaitForRunAttention,
  spyOnJsonStdout,
  spyOnStderr,
  firstJsonPayload,
  createTestWorkflowHost,
} from '../test-support/workflow-command-harness';
import { describe, it, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import { mockWorkflowRun } from '@archon/core/test/mocks/workflow-run';
import { runAttention, type WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import {
  QUEUED_START,
  queueStart,
  RETURNED_START,
  returnStart,
} from '../test-support/queued-start-fixture';
import { getRun } from '../test-support/get-run';
import { answered } from '../test-support/answered';
import { queuedStartLines } from './queued-start-text';
import { workflowWaitCommand } from './workflow-query';

describe('workflowWaitCommand', () => {
  const FULL_ID = '0b1ee8da-1111-2222-3333-444455556666';
  let consoleSpy: ReturnType<typeof spyOn>;
  let stdoutSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    stdoutSpy = spyOnJsonStdout();
    mockWaitForRunAttention.mockClear();
    mockLookupWorkflowRun.mockResolvedValue({ id: FULL_ID } as WorkflowRun);
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    stdoutSpy.mockRestore();
  });

  const terminal = (status: string) => ({
    kind: 'attention',
    attention: { kind: 'terminal', runId: FULL_ID, status, at: new Date('2026-08-28T12:00:00Z') },
  });

  /** A host on which the wait ends with what `run`'s row needs. */
  function waitedOn(run: WorkflowRun) {
    mockWaitForRunAttention.mockResolvedValueOnce({
      kind: 'attention',
      attention: runAttention(run),
    });
    const host = createTestWorkflowHost();
    const read = host.deps.store.getWorkflowRun;
    host.deps.store.getWorkflowRun = async id => (id === run.id ? run : read(id));
    return host;
  }
  const pausedAt = (wait: Record<string, unknown>): WorkflowRun => ({
    ...mockWorkflowRun,
    id: FULL_ID,
    status: 'paused',
    metadata: {
      wait: { owner: 'node', kind: 'attention', waitingSince: '2026-08-28T10:00:00Z', ...wait },
    },
  });

  it.each([false, true])(
    'returns live tool attention with exit 0 and no resume advice (json=%s)',
    async json => {
      const child: WorkflowRun = {
        ...mockWorkflowRun,
        id: 'child-run',
        metadata: {
          tool_call_attention: [
            {
              streamId: 's',
              nodeId: 'implement',
              provider: 'codex',
              toolCallId: 'call',
              name: 'bash',
              title: 'bun test',
              startedAt: '2026-10-01T00:00:00Z',
              lastProgressAt: '2026-10-01T00:00:00Z',
              raisedAt: '2026-10-01T00:30:00Z',
              thresholdMs: 1800000,
            },
          ],
        },
      };
      expect(await workflowWaitCommand(waitedOn(child), FULL_ID, json, '/repo')).toBe(0);
      if (json)
        expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
          result: 'attention',
          attention: { kind: 'stalled_tool_calls', runId: 'child-run', status: 'running' },
        });
      else {
        const printed = consoleSpy.mock.calls.flat().join(' ');
        expect(printed).toContain(`Run ${FULL_ID} waits for sub-run child-run:`);
        expect(printed).toContain('work remains running');
        expect(printed).toContain('implement');
        expect(printed).toContain('bun test');
        expect(printed).not.toContain('resume');
      }
    }
  );

  it('exits 0 and names the terminal status', async () => {
    mockWaitForRunAttention.mockResolvedValueOnce(terminal('failed'));

    const code = await workflowWaitCommand(createTestWorkflowHost(), FULL_ID, undefined, '/repo');

    expect(code).toBe(0);
    // A failed run is a successful WAIT — mapping run state onto the exit code would
    // make a legitimately cancelled run look like a broken command.
    expect(consoleSpy.mock.calls.flat().join(' ')).toContain(`Run ${FULL_ID} failed.`);
  });

  it('offers only abandon for a wait an older version recorded without a pause id', async () => {
    const host = waitedOn(pausedAt({ nodeId: 'rerun-ci', message: 'Rerun?' }));
    const code = await workflowWaitCommand(host, FULL_ID, undefined, '/repo');

    expect(code).toBe(0);
    const printed = consoleSpy.mock.calls.flat().join(' ');
    expect(printed).toContain("attention wait 'rerun-ci'");
    expect(printed).toContain(`archon workflow abandon --run ${FULL_ID}`);
    expect(printed).not.toContain('resume');
  });

  it('names how to answer a multi_select attention wait at its occurrence', async () => {
    const host = waitedOn(
      pausedAt({
        nodeId: 'pick',
        pauseId: 'pause-7',
        message: 'Which checks?',
        form: 'multi_select',
        options: [{ id: 'lint' }, { id: 'test', label: 'Tests' }],
      })
    );
    const code = await workflowWaitCommand(host, FULL_ID, undefined, '/repo');

    expect(code).toBe(0);
    const printed = consoleSpy.mock.calls.flat().join(' ');
    expect(printed).toContain(`Run ${FULL_ID}:\n  Needs attention: Which checks?`);
    expect(printed).toContain(
      `archon workflow answer --ref ${FULL_ID}:pause-7 --choose lint [--choose <id>]`
    );
    expect(printed).toContain(
      `Tests (test): \`archon workflow answer --ref ${FULL_ID}:pause-7 --choose test [--choose <id>]`
    );
    expect(printed).not.toContain('workflow resume');
  });

  it('leads with the recommendation and says what each option does', async () => {
    const host = waitedOn(
      pausedAt({
        nodeId: 'ask',
        pauseId: 'pause-8',
        message: 'Merge it?',
        form: 'select',
        options: [
          { id: 'merge', label: 'Merge it', does: 'Squash-merges the pull request.' },
          { id: 'hold' },
        ],
        recommendation: { option: 'merge', why: 'Review is ready.', confidence: 'high' },
      })
    );
    const code = await workflowWaitCommand(host, FULL_ID, undefined, '/repo');

    expect(code).toBe(0);
    const printed = consoleSpy.mock.calls.flat().join(' ');
    expect(printed).toContain(
      'Accept the recommendation: merge (high confidence). Review is ready.'
    );
    expect(printed).toContain(
      `Merge it (merge): Squash-merges the pull request.\n    \`archon workflow answer --ref ${FULL_ID}:pause-8 --choose merge [--text <text>]\``
    );
  });

  it('exits 3 with the observed status when the deadline passes', async () => {
    mockWaitForRunAttention.mockResolvedValueOnce({
      kind: 'deadline',
      runId: FULL_ID,
      observedStatus: 'running',
    });

    const code = await workflowWaitCommand(createTestWorkflowHost(), FULL_ID, true, '/repo', 5);

    expect(code).toBe(3);
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
      ok: true,
      action: 'wait',
      runId: FULL_ID,
      result: 'deadline',
      observedStatus: 'running',
    });
    expect(mockWaitForRunAttention).toHaveBeenCalledWith(expect.any(Object), FULL_ID, {
      deadlineMs: 5000,
      onAttached: expect.any(Function),
    });
  });

  it('renders owner loss as an unchanged non-terminal run with the moves that are left', async () => {
    mockWaitForRunAttention.mockResolvedValueOnce({
      kind: 'owner_lost',
      runId: FULL_ID,
      observedStatus: 'running',
      lost: { id: FULL_ID, status: 'running' },
    });

    const code = await workflowWaitCommand(createTestWorkflowHost(), FULL_ID, undefined, '/repo');

    expect(code).toBe(0);
    const printed = consoleSpy.mock.calls.flat().join(' ');
    expect(printed).toContain(`archon workflow resume --run ${FULL_ID}`);
    expect(printed).toContain(`lost its execution owner while still running`);
    expect(printed).toContain('The run was not changed');
    expect(printed).toContain(`archon workflow abandon --run ${FULL_ID}`);
  });

  it('names only abandon for a run asked to stop, and for the sub-run a parent waits on', async () => {
    const stopRequested = { at: '2026-12-01T10:00:00.000Z', by: null };
    const lostRuns = [
      { id: FULL_ID, status: 'running', stopRequested },
      { id: 'child-1', status: 'running', stopRequested },
      { id: 'child-1', status: 'pending' },
    ] as const;
    for (const lost of lostRuns) {
      consoleSpy.mockClear();
      mockWaitForRunAttention.mockResolvedValueOnce({
        kind: 'owner_lost',
        runId: FULL_ID,
        observedStatus: lost.id === FULL_ID ? 'running' : 'paused',
        lost,
      });
      expect(await workflowWaitCommand(createTestWorkflowHost(), FULL_ID, undefined, '/repo')).toBe(
        0
      );
      const printed = consoleSpy.mock.calls.flat().join(' ');
      expect(printed).toContain(`archon workflow abandon --run ${lost.id}`);
      expect(printed).not.toContain('resume');
      if (lost.id !== FULL_ID)
        expect(printed).toContain(`waits on its sub-run child-1, which is ${lost.status}`);
    }
  });

  it('emits owner_lost JSON without inventing attention or terminal status', async () => {
    mockWaitForRunAttention.mockResolvedValueOnce({
      kind: 'owner_lost',
      runId: FULL_ID,
      observedStatus: 'paused',
      lost: {
        id: 'child-1',
        status: 'running',
        stopRequested: { at: '2026-12-01T10:00:00.000Z', by: null },
      },
    });

    const code = await workflowWaitCommand(createTestWorkflowHost(), FULL_ID, true, '/repo');
    const payload = JSON.parse(firstJsonPayload(stdoutSpy)) as Record<string, unknown>;

    expect(code).toBe(0);
    expect(payload).toEqual({
      ok: true,
      action: 'wait',
      runId: FULL_ID,
      result: 'owner_lost',
      observedStatus: 'paused',
    });
    expect(payload).not.toHaveProperty('status');
    expect(payload).not.toHaveProperty('attention');
  });

  it('says where a quiet sub-run on another host ran and what to do, as text and as JSON', async () => {
    const elsewhere = {
      run: { id: 'far-child', parentRunId: FULL_ID },
      owner: { host: 'other-host', pid: 7 },
      lastSeenAt: '2026-12-30T07:00:00.000Z',
      lastActivityAt: null,
    };
    const result = {
      kind: 'owner_elsewhere',
      runId: FULL_ID,
      observedStatus: 'paused',
      elsewhere,
    } as const;
    mockWaitForRunAttention.mockResolvedValueOnce(result).mockResolvedValueOnce(result);

    expect(await workflowWaitCommand(createTestWorkflowHost(), FULL_ID, undefined, '/repo')).toBe(
      0
    );
    const printed = consoleSpy.mock.calls.flat().join(' ');
    expect(printed).toContain('on other-host: archon workflow resume --run far-child');

    expect(await workflowWaitCommand(createTestWorkflowHost(), FULL_ID, true, '/repo')).toBe(0);
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toEqual({
      ok: true,
      action: 'wait',
      runId: FULL_ID,
      result: 'owner_elsewhere',
      observedStatus: 'paused',
      elsewhere,
    });
  });

  it('announces the attachment on stderr, leaving stdout one --json document', async () => {
    const stderrSpy = spyOnStderr();
    mockWaitForRunAttention.mockImplementationOnce(async (_store, _runId, opts) => {
      await opts?.onAttached?.('running');
      return terminal('cancelled');
    });

    const code = await workflowWaitCommand(createTestWorkflowHost(), FULL_ID, true, '/repo');

    expect(code).toBe(0);
    // stderr is the whole point: a progress line on stdout would break the --json
    // contract that a consumer gets exactly one document.
    expect(stdoutSpy.mock.calls).toHaveLength(1);
    expect(JSON.parse(String(stderrSpy.mock.calls[0]?.[0]))).toEqual({
      ok: true,
      action: 'wait',
      runId: FULL_ID,
      result: 'waiting',
      observedStatus: 'running',
    });
    stderrSpy.mockRestore();
  });

  it('names the run and the status it attached on in human mode', async () => {
    const stderrSpy = spyOnStderr();
    mockWaitForRunAttention.mockImplementationOnce(async (_store, _runId, opts) => {
      await opts?.onAttached?.('paused');
      return terminal('completed');
    });

    await workflowWaitCommand(createTestWorkflowHost(), FULL_ID, undefined, '/repo');

    expect(String(stderrSpy.mock.calls[0]?.[0])).toBe(
      `Waiting on run ${FULL_ID} — currently paused.\n`
    );
    stderrSpy.mockRestore();
  });

  it('says when the owner cannot be checked from this host', async () => {
    const stderrSpy = spyOnStderr();
    const recordedOwner = { host: 'build-2', pid: 4242, uid: 501 };
    const announceUnknown: Parameters<typeof mockWaitForRunAttention.mockImplementation>[0] =
      async (_store, _runId, opts) => {
        await opts?.onAttached?.('running', { kind: 'unknown', recordedOwner });
        return terminal('completed');
      };
    mockWaitForRunAttention.mockImplementationOnce(announceUnknown);
    mockWaitForRunAttention.mockImplementationOnce(announceUnknown);

    await workflowWaitCommand(createTestWorkflowHost(), FULL_ID, true, '/repo');
    await workflowWaitCommand(createTestWorkflowHost(), FULL_ID, undefined, '/repo');

    expect(JSON.parse(String(stderrSpy.mock.calls[0]?.[0]))).toEqual({
      ok: true,
      action: 'wait',
      runId: FULL_ID,
      result: 'waiting',
      observedStatus: 'running',
      ownerLiveness: 'unknown',
      recordedOwner,
    });
    expect(String(stderrSpy.mock.calls[1]?.[0])).toBe(
      `Waiting on run ${FULL_ID} — currently running. Its owner ran on host build-2 (uid 501), whose endpoint this host cannot reach, so whether it is still alive is unknown.\n`
    );
    stderrSpy.mockRestore();
  });

  it('fails the wait when the attachment line cannot be delivered', async () => {
    // The line carries an ordering, so losing it silently is the one outcome that
    // defeats it — and `console.error` to a closed pipe is exactly that no-op.
    const stderrSpy = spyOn(process.stderr, 'write').mockImplementation((...args: unknown[]) => {
      const callback = args.find(arg => typeof arg === 'function');
      if (typeof callback === 'function') {
        (callback as (error: Error) => void)(
          Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
        );
      }
      return true;
    });
    mockWaitForRunAttention.mockImplementationOnce(async (_store, _runId, opts) => {
      await opts?.onAttached?.('running');
      return terminal('completed');
    });

    const code = await workflowWaitCommand(createTestWorkflowHost(), FULL_ID, true, '/repo');

    expect(code).toBe(1);
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
      ok: false,
      action: 'wait',
      error: 'write EPIPE',
    });
    stderrSpy.mockRestore();
  });

  it('waits indefinitely when no timeout is given', async () => {
    mockWaitForRunAttention.mockResolvedValueOnce(terminal('completed'));

    await workflowWaitCommand(createTestWorkflowHost(), FULL_ID, undefined, '/repo');

    expect(mockWaitForRunAttention).toHaveBeenCalledWith(expect.any(Object), FULL_ID, {
      onAttached: expect.any(Function),
    });
  });

  it('emits the attention value verbatim under --json', async () => {
    mockWaitForRunAttention.mockResolvedValueOnce({
      kind: 'attention',
      attention: {
        kind: 'attention',
        runId: FULL_ID,
        nodeId: 'review',
        occurrence: 'pause-1',
        ref: `${FULL_ID}:pause-1`,
        message: 'Approve?',
        form: 'approval',
        options: [{ id: 'approve' }, { id: 'reject' }],
      },
    });

    const code = await workflowWaitCommand(createTestWorkflowHost(), FULL_ID, true, '/repo');

    expect(code).toBe(0);
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toEqual({
      ok: true,
      action: 'wait',
      runId: FULL_ID,
      result: 'attention',
      attention: {
        kind: 'attention',
        runId: FULL_ID,
        nodeId: 'review',
        occurrence: 'pause-1',
        ref: `${FULL_ID}:pause-1`,
        message: 'Approve?',
        form: 'approval',
        options: [{ id: 'approve' }, { id: 'reject' }],
      },
    });
  });

  it('resolves a short prefix before waiting (#2871 defect class)', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const codebaseDb = await import('@archon/core/db/codebases');
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'cb-1',
      name: 'proj',
      default_cwd: '/repo',
    });
    (workflowDb.findWorkflowRunsByIdPrefix as ReturnType<typeof mock>).mockResolvedValueOnce([
      { id: FULL_ID },
    ]);
    mockWaitForRunAttention.mockResolvedValueOnce(terminal('completed'));

    const code = await workflowWaitCommand(
      createTestWorkflowHost(),
      '0b1ee8da',
      undefined,
      '/repo'
    );

    expect(code).toBe(0);
    expect(mockWaitForRunAttention).toHaveBeenCalledWith(expect.any(Object), FULL_ID, {
      onAttached: expect.any(Function),
    });
  });

  it('never throws in --json mode when the wait itself fails', async () => {
    mockWaitForRunAttention.mockRejectedValueOnce(new Error('database unreachable'));

    const code = await workflowWaitCommand(createTestWorkflowHost(), FULL_ID, true, '/repo');

    expect(code).toBe(1);
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
      ok: false,
      action: 'wait',
      error: 'database unreachable',
    });
  });

  it('throws in human mode when the wait itself fails', async () => {
    mockWaitForRunAttention.mockRejectedValueOnce(new Error('database unreachable'));

    await expect(
      workflowWaitCommand(createTestWorkflowHost(), FULL_ID, undefined, '/repo')
    ).rejects.toThrow('Failed to wait for workflow run: database unreachable');
  });

  it('refuses an id that names neither a run nor a start without waiting', async () => {
    mockLookupWorkflowRun.mockResolvedValue(null);

    const refused = workflowWaitCommand(createTestWorkflowHost(), FULL_ID, true, '/repo');
    expect(await answered(refused)).toBe(2);

    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toEqual({
      ok: false,
      action: 'wait',
      runId: FULL_ID,
      refusal: { code: 'unknown_run', message: `Workflow run not found: ${FULL_ID}` },
    });
    expect(mockWaitForRunAttention).not.toHaveBeenCalled();
  });

  describe('on a queued start', () => {
    const { id } = QUEUED_START.request;
    let stderrSpy: ReturnType<typeof spyOn>;

    beforeEach(() => {
      stderrSpy = spyOnStderr();
    });
    afterEach(() => {
      stderrSpy.mockRestore();
    });

    it('waits until it is admitted, then on its run, under one deadline', async () => {
      const { host, getWorkflowRun } = queueStart(createTestWorkflowHost());
      getWorkflowRun.mockResolvedValueOnce(null).mockResolvedValue({ id } as WorkflowRun);
      mockWaitForRunAttention.mockResolvedValueOnce(terminal('completed'));

      expect(await workflowWaitCommand(host, id, undefined, '/repo', 60)).toBe(0);

      expect(String(stderrSpy.mock.calls[0]?.[0])).toContain(
        queuedStartLines(QUEUED_START).join('\n')
      );
      const [, waitedId, options] = mockWaitForRunAttention.mock.calls[0] ?? [];
      expect(waitedId).toBe(id);
      const { deadlineMs } = options as { deadlineMs: number };
      expect(deadlineMs).toBeGreaterThan(0);
      expect(deadlineMs).toBeLessThan(60_000);
    });

    it('is refused and says how the start ended when it is withdrawn meanwhile', async () => {
      const { host, getResourceStartRequest } = queueStart(createTestWorkflowHost(), {
        status: 'withdrawn',
      });
      getResourceStartRequest.mockResolvedValueOnce(QUEUED_START.request);

      expect(await answered(workflowWaitCommand(host, id, true, '/repo'))).toBe(2);

      expect(JSON.parse(firstJsonPayload(stdoutSpy))).toEqual({
        ok: false,
        action: 'wait',
        runId: id,
        start: { status: 'withdrawn', receiptId: null },
        refusal: {
          code: 'unknown_run',
          message: `Workflow run not found: ${id}\nThe start was withdrawn before it ran.`,
        },
      });
      expect(mockWaitForRunAttention).not.toHaveBeenCalled();
    });

    it('exits 3 as still queued when the deadline passes first', async () => {
      const { host } = queueStart(createTestWorkflowHost());

      expect(await workflowWaitCommand(host, id, true, '/repo', 0.05)).toBe(3);

      const queued = { ok: true, action: 'wait', runId: id, observedStatus: 'queued' };
      expect(JSON.parse(String(stderrSpy.mock.calls[0]?.[0]))).toEqual({
        ...queued,
        result: 'waiting',
        start: expect.objectContaining({ kind: 'start', id, status: 'queued', workflow: 'plan' }),
      });
      expect(JSON.parse(firstJsonPayload(stdoutSpy))).toEqual({ ...queued, result: 'deadline' });
      expect(mockWaitForRunAttention).not.toHaveBeenCalled();
    });

    /** The `start` that wait announces under `--json`, which is what get prints for the id. */
    async function announcedStart(host: ReturnType<typeof createTestWorkflowHost>) {
      const claim = { id: 'project', name: 'acme', default_cwd: '/checkout', storage_key: null };
      const codebases = { ...host.records.codebases, listCodebaseClaims: async () => [claim] };
      Object.assign(host, { records: { ...host.records, codebases } });
      expect(await workflowWaitCommand(host, id, true, '/repo', 0.05)).toBe(3);
      const { start } = JSON.parse(String(stderrSpy.mock.calls[0]?.[0]));
      stdoutSpy.mockClear();
      expect(await getRun(host, id, { json: true })).toBe(0);
      const { ok, ...got } = JSON.parse(firstJsonPayload(stdoutSpy));
      expect(ok).toBe(true);
      expect(start).toEqual(got);
      return start;
    }

    it('describes a start queued behind a usage limit as get does, with that limit', async () => {
      // Admission stores the paused run that waits for the limit as what the start queued behind.
      const { host } = queueStart(createTestWorkflowHost(), {
        resource: `start:${id}`,
        blocker: { kind: 'run', id: 'limited' },
        blockerRunStatus: 'paused',
      });
      const resumeAt = '2027-01-01T10:00:00.000Z';
      const usageLimit = { provider: 'claude', resumeAt, runId: 'limited' };
      Object.assign(host.deps.store, {
        listResourceSlots: async () => [],
        listUsageLimitedStarts: async () => [{ requestId: id, usageLimit }],
      });

      expect(await announcedStart(host)).toMatchObject({
        status: 'queued',
        project: { id: 'project', name: 'acme' },
        slot: null,
        blocker: { kind: 'run', id: 'limited', runStatus: 'paused' },
        holds: [],
        runHolds: [],
        usageLimit: { provider: 'claude', resetAt: resumeAt, runId: 'limited' },
      });
    });

    it('describes a held queued start as get does, with each hold that keeps it', async () => {
      const { host } = queueStart(createTestWorkflowHost());
      const set = { setBy: 'cli', setAt: '2026-12-22T10:00:00.000Z', setId: 's', until: null };
      const hold = { ...set, id: 'h1', target: { scope: 'install' as const }, reason: 'upkeep' };
      const runHold = {
        ...set,
        id: 'h2',
        target: { scope: 'run' as const, runId: 'holder' },
        reason: 'pid 7 was left running',
      };
      Object.assign(host.deps.store, {
        listHeldStarts: async () => [{ requestId: id, kind: 'queued', holds: [hold] }],
        listHolds: async () => ({ holds: [hold, runHold], allows: [] }),
      });

      expect(await announcedStart(host)).toMatchObject({ holds: [hold], runHolds: [runHold] });
    });

    it('describes a start still to be prepared as get does', async () => {
      const { host } = returnStart(createTestWorkflowHost(), {
        codebaseId: 'project',
        hostId: 'host',
      });

      expect(await announcedStart(host)).toMatchObject({
        status: 'pending',
        project: { id: 'project', name: 'acme' },
        hostId: 'host',
        ...RETURNED_START,
      });
    });
  });
});

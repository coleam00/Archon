/**
 * The end-processes operation's conformance fixtures: every surface (core called directly, the
 * CLI, HTTP, chat tools) runs them through its own transport, from `runOperatorConformance`. They
 * run against real processes, which each fixture starts itself and ends by its recorded PID.
 */
import { describe, expect, test } from 'bun:test';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { processTableSupported } from '@archon/paths/process-table';
import { leftoverProcessesPath, searchLeftovers } from '../services/leftover-processes';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';
import type { RunEndProcessesRefusal } from './run-end-processes-operation';

/** The end-processes operation's fixtures, over the install `host` opens. */
export function runEndProcessesConformance(host: ConformanceHost): void {
  describe.skipIf(!processTableSupported)('run end-processes', () => {
    const { call } = host;

    async function newRun(): Promise<string> {
      const run = await host.store.createWorkflowRun({
        workflow_name: 'review',
        user_message: '',
        codebase_id: host.codebaseId,
      });
      await host.store.claimPendingWorkflowRun(run.id);
      return run.id;
    }

    /** `count` processes an agent of `runId` started in groups of their own, for `use`. */
    async function withLeft(
      runId: string,
      count: number,
      use: (children: { pid: string; child: ChildProcess }[]) => Promise<void>
    ): Promise<void> {
      const children = Array.from({ length: count }, () =>
        spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          detached: true,
          env: { ...process.env, WORKFLOW_ID: runId },
          stdio: 'ignore',
        })
      );
      try {
        await use(children.map(child => ({ pid: String(child.pid), child })));
      } finally {
        for (const child of children) child.kill('SIGKILL');
      }
    }

    const refused = (code: RunEndProcessesRefusal['code']): SurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String) } as RunEndProcessesRefusal,
    });

    test("ends the named process of an ended run, then the rest, and nothing that is not the run's", async () => {
      const runId = await newRun();
      const otherRun = await newRun();
      await withLeft(otherRun, 1, async ([other]) => {
        await withLeft(runId, 2, async ([first, second]) => {
          if (!first || !second || !other) throw new Error('A child did not start');
          expect(await call('runEndProcesses', { run: runId })).toMatchObject(refused('not_ended'));
          await host.store.completeWorkflowRun(runId, { duration_ms: 1 });
          expect(await call('runEndProcesses', { run: runId })).toMatchObject(
            refused('none_listed')
          );
          await searchLeftovers(host.store);
          expect(
            await call('runEndProcesses', { run: runId, processes: [first.pid, other.pid] })
          ).toMatchObject(refused('not_listed'));

          const gone = once(first.child, 'exit');
          const ended = (pid: string): SurfaceOutcome => ({
            ok: true,
            result: { runId, processes: [{ pid: Number(pid), outcome: 'ended' }] },
          });
          expect(await call('runEndProcesses', { run: runId, processes: [first.pid] })).toEqual(
            ended(first.pid)
          );
          await gone;
          expect(second.child.exitCode ?? second.child.signalCode).toBeNull();

          expect(await call('runEndProcesses', { run: runId })).toEqual(ended(second.pid));
          expect(await call('runEndProcesses', { run: runId })).toMatchObject(
            refused('none_listed')
          );
          expect(other.child.exitCode ?? other.child.signalCode).toBeNull();
        });
      });
    });

    test('does not signal a process whose id was reused after the listing', async () => {
      const runId = await newRun();
      await withLeft(runId, 1, async ([left]) => {
        if (!left) throw new Error('The child did not start');
        await host.store.completeWorkflowRun(runId, { duration_ms: 1 });
        await searchLeftovers(host.store);
        // The listing named the process that had this id before the child got it.
        const path = leftoverProcessesPath(host.home);
        const listing = JSON.parse(await readFile(path, 'utf8')) as {
          processes: { runId: string; start: string }[];
        };
        for (const listed of listing.processes)
          if (listed.runId === runId) listed.start = 'earlier';
        await writeFile(path, JSON.stringify(listing));
        expect(await call('runEndProcesses', { run: runId })).toMatchObject({
          ok: true,
          result: { processes: [{ pid: Number(left.pid), outcome: 'changed' }] },
        });
        expect(left.child.exitCode ?? left.child.signalCode).toBeNull();
      });
    });
  });

  test('run end-processes refuses a process id that would address a group', async () => {
    expect(await host.call('runEndProcesses', { run: 'any', processes: ['-1'] })).toMatchObject({
      ok: false,
      refusal: { code: 'input_invalid' },
    });
  });
}

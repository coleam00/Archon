/**
 * The ended-run list's conformance fixtures: every surface (core called directly, the CLI,
 * HTTP, the chat tools, MCP) runs them through its own transport, from
 * `runOperatorConformance`, and must return the same result, or the same refusal, for the same
 * input. Other suites end runs in the conformance project too, so these run in one of their own.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { EndedRunList } from '@archon/workflows/run-ended-list';
import { RUN_GRAPH_METADATA_KEY } from '@archon/workflows/schemas/terminal-record';
import type { RunCompletedOutcome } from '@archon/workflows/schemas/run-status';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { ConformanceHost } from './operation.conformance';

const PROJECT = 'ended-runs';
type NewRun = Parameters<IWorkflowStore['createWorkflowRun']>[0];

export function runListEndedConformance(host: ConformanceHost): void {
  describe('ended-run list operation', () => {
    let codebaseId: string;
    let failed: string;
    let failedSubRun: string;
    let saidFailed: string;
    let noReason: string;
    let replanned: string;
    let namedFailed: string;
    let old: string;

    async function running(input: Partial<NewRun> = {}): Promise<string> {
      const run = await host.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        codebase_id: codebaseId,
        ...input,
      });
      await host.store.claimPendingWorkflowRun(run.id);
      return run.id;
    }
    async function completed(outcome: RunCompletedOutcome, input?: Partial<NewRun>) {
      const id = await running(input);
      await host.store.completeWorkflowRun(id, { duration_ms: 1 }, undefined, { outcome });
      return id;
    }
    async function list(input: Record<string, unknown>): Promise<EndedRunList> {
      const outcome = await host.call('runListEnded', { since: '7d', project: PROJECT, ...input });
      if (!outcome.ok) throw new Error(outcome.refusal.message);
      return outcome.result as EndedRunList;
    }
    const byId = (read: EndedRunList, id: string) => read.runs.find(run => run.id === id);
    const ids = (read: EndedRunList): string[] => read.runs.map(run => run.id).sort();

    beforeAll(async () => {
      const { createCodebase } = await import('../db/codebases');
      const { pool } = await import('../db/connection');
      const cwd = join(host.home, PROJECT);
      await mkdir(cwd);
      codebaseId = (await createCodebase({ name: PROJECT, default_cwd: cwd })).id;

      failed = await running({ item_key: 'issue-7' });
      failedSubRun = await running({ parent_run_id: failed });
      await host.store.failWorkflowRun(failedSubRun, 'tsc found 3 errors');
      await host.store.failWorkflowRun(failed, 'sub-run failed');
      // What a completed run says of its failure is what its `returns:` node returned.
      saidFailed = await running({
        metadata: { [RUN_GRAPH_METADATA_KEY]: { node_ids: ['verdict'], returns: 'verdict' } },
      });
      await host.store.persistWorkflowEvent({
        workflow_run_id: saidFailed,
        event_type: 'node_completed',
        step_name: 'verdict',
        data: { node_output: 'Two of nine checks are red.' },
      });
      await host.store.completeWorkflowRun(saidFailed, { duration_ms: 1 }, undefined, {
        outcome: { kind: 'boolean', value: 'failed' },
      });
      noReason = await completed({ kind: 'boolean', value: 'failed' });
      await completed({ kind: 'boolean', value: 'succeeded' });
      replanned = await completed({ kind: 'enum', value: 'replan' });
      namedFailed = await completed({ kind: 'enum', value: 'failed' });
      old = await running();
      await host.store.failWorkflowRun(old, 'long ago');
      await pool.query(
        "UPDATE remote_agent_workflow_runs SET completed_at = datetime('now', '-8 days') WHERE id = $1",
        [old]
      );
    });

    test('lists what failed since a time, whichever way, each with why', async () => {
      const read = await list({ failed: true });
      // The old run, the succeeded one and both named outcomes are left out.
      expect(ids(read)).toEqual([failed, failedSubRun, saidFailed, noReason].sort());
      expect(read).toMatchObject({ total: 4, ending: { kind: 'failed' }, degraded: [] });
      expect(byId(read, failed)).toMatchObject({
        status: 'failed',
        project: { id: codebaseId, name: PROJECT, key: expect.any(String) },
        item: { key: 'issue-7', title: null },
        parentRunId: null,
        reason: ['sub-run failed'],
      });
      expect(byId(read, failedSubRun)).toMatchObject({
        item: null,
        parentRunId: failed,
        reason: ['tsc found 3 errors'],
      });
      expect(byId(read, saidFailed)).toMatchObject({
        status: 'completed',
        outcome: 'failed',
        reason: ['Two of nine checks are red.'],
      });
      expect(byId(read, noReason)?.reason).toEqual([]);
      expect(read.namedOutcomes).toEqual([
        { outcome: 'failed', runs: 1 },
        { outcome: 'replan', runs: 1 },
      ]);
    });

    test('lists the runs that completed with a named outcome, even one called failed', async () => {
      const read = await list({ outcome: 'replan' });
      expect(ids(read)).toEqual([replanned]);
      expect(read.runs[0]).not.toHaveProperty('reason');
      expect(read).not.toHaveProperty('note');
      // These two are also the boolean outcomes, so the list says that it leaves those out.
      for (const [outcome, named] of [
        ['failed', [namedFailed]],
        ['succeeded', []],
      ] as const) {
        const spelledAsBoolean = await list({ outcome });
        expect(ids(spelledAsBoolean)).toEqual([...named]);
        expect(spelledAsBoolean.note).toContain(`boolean outcome '${outcome}' are not included`);
        expect(spelledAsBoolean.note).toContain('failed: true');
      }
    });

    test('says how many match past the limit, and reads the whole install with all', async () => {
      const read = await list({ failed: true, limit: 1 });
      expect(read.runs).toHaveLength(1);
      expect(read.total).toBe(4);
      const all = await list({ failed: true, project: undefined, all: true, limit: 500 });
      expect(ids(all)).toEqual(expect.arrayContaining([failed, saidFailed]));
    });

    test('ends the window at a time, for the starts refused in it too', async () => {
      const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();
      const read = await list({ since: '2d', until: weekAgo, failed: true });
      expect(ids(read)).toEqual([old]);
      expect(read).toMatchObject({ until: weekAgo, total: 1, refusedStarts: [], refusedTotal: 0 });
      expect(await list({ outcome: 'replan' })).not.toHaveProperty('refusedTotal');
    });

    test('refuses a contradictory or incomplete filter, a bad time and an unknown project', async () => {
      const refused = async (input: Record<string, unknown>) => {
        const outcome = await host.call('runListEnded', input);
        return outcome.ok ? undefined : outcome.refusal.code;
      };
      const scope = { project: PROJECT };
      for (const input of [
        { ...scope, since: '7d', failed: true, outcome: 'replan' },
        { ...scope, since: 'yesterday', failed: true },
        { ...scope, since: '7d', until: '8d', failed: true },
        { ...scope, since: '2999-01-01', failed: true },
        { ...scope, since: '7d', failed: true, all: true },
        { ...scope, since: '7d', failed: true, limit: 0 },
      ])
        expect(await refused(input), JSON.stringify(input)).toBe('input_invalid');
      expect(await refused({ since: '7d', failed: true, project: 'nowhere' })).toBe(
        'unknown_project'
      );
    });
  });
}

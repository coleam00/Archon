/**
 * The run list's conformance fixtures: every surface (core called directly, the CLI, HTTP, the
 * chat tools, MCP) runs them through its own transport, from `runOperatorConformance`, and must
 * return the same document, or the same refusal, for the same input. Other suites leave runs in
 * the conformance project, so these are in projects of their own.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { storageKeyToRecord } from '@archon/paths/archon-paths';
import type { ListedProject } from '@archon/workflows/run-fields';
import type { RunSummary } from '@archon/workflows/run-summary';
import type { IWorkflowStore } from '@archon/workflows/store';
import { startRunLiveOwner } from '../services/run-live-owner';
import type { RunList } from '../workflows/run-list-read';
import { invokeOperation } from './operation';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';
import { operatorOperations } from './operator-operations';
import { signedIn } from './operator-permissions.conformance';

type NewRun = Parameters<IWorkflowStore['createWorkflowRun']>[0];
type Input = Record<string, unknown>;

export function runListConformance(host: ConformanceHost): void {
  describe('run list operation', () => {
    let project: ListedProject;
    /** Five runs that started in one instant, two of them failed and open. */
    let sameInstant: string[];
    let openRuns: string[];

    async function newProject(name: string): Promise<ListedProject> {
      const { createCodebase } = await import('../db/codebases');
      const cwd = join(host.home, name);
      await mkdir(cwd);
      const codebase = await createCodebase({ name, default_cwd: cwd });
      return { id: codebase.id, name, key: storageKeyToRecord(codebase) };
    }
    async function running(input: Partial<NewRun> = {}): Promise<string> {
      const run = await host.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        codebase_id: project.id,
        ...input,
      });
      await host.store.claimPendingWorkflowRun(run.id);
      return run.id;
    }
    async function failed(input?: Partial<NewRun>): Promise<string> {
      const id = await running(input);
      await host.store.failWorkflowRun(id, 'broke');
      return id;
    }
    async function startedAt(ids: readonly string[], at: string): Promise<void> {
      const { pool } = await import('../db/connection');
      for (const id of ids)
        await pool.query('UPDATE remote_agent_workflow_runs SET started_at = $1 WHERE id = $2', [
          at,
          id,
        ]);
    }

    const listOf = (outcome: SurfaceOutcome): RunList => {
      if (!outcome.ok) throw new Error(outcome.refusal.message);
      return outcome.result as RunList;
    };
    const list = async (input: Input = {}): Promise<RunList> =>
      listOf(await host.call('runList', { project: project.id, ...input }));
    const ids = (runs: readonly RunSummary[]): string[] => runs.map(run => run.id);

    beforeAll(async () => {
      project = await newProject('listed-runs');
      const open = [await failed(), await failed({ item_key: 'open-item' })];
      sameInstant = [...open, await running(), await running(), await running()];
      await startedAt(sameInstant, '2026-01-02 03:04:05');

      // Failed runs that are not open: one was adopted, one is on an item that was ended, and
      // one is the sub-run of a run on that item.
      const adopted = await failed();
      const adopter = await running({ adopted_from_run_id: adopted });
      await host.store.completeWorkflowRun(adopter, { duration_ms: 1 });
      const onEnded = await failed({ item_key: 'ended-item' });
      const subRunOfEnded = await failed({ parent_run_id: onEnded });
      await startedAt([adopted, adopter, onEnded, subRunOfEnded], '2026-01-01 00:00:00');
      const end = await host.call('itemEnd', {
        project: project.id,
        item: 'ended-item',
        reason: 'Done elsewhere.',
      });
      expect(end.ok).toBe(true);
      const newestOpen = await failed();
      await startedAt([newestOpen], '2026-01-03 00:00:00');
      openRuns = [newestOpen, ...open.sort().reverse()];
    });

    /** Every page to the end; `between` runs once, after the first. */
    async function walk(input: Input, between?: () => Promise<unknown>): Promise<string[]> {
      const seen: string[] = [];
      let after: string | null = null;
      do {
        const page: RunList = await list({ ...input, ...(after === null ? {} : { after }) });
        seen.push(...ids(page.runs));
        if (after === null) await between?.();
        after = page.next;
      } while (after !== null);
      return seen;
    }

    test('a running run on no item is listed, and runCancel with its id stops it', async () => {
      const started = await running({ user_message: '\n  Fix the login form\nIt fails.' });
      const owner = await startRunLiveOwner(started);
      try {
        const read = await list({ status: ['running'] });
        const found = read.runs.find(run => run.id === started);
        expect(found).toEqual({
          id: started,
          workflow: 'build',
          pack: null,
          status: 'running',
          outcome: null,
          startedAt: expect.any(String),
          completedAt: null,
          cancelledByNode: null,
          project,
          item: null,
          parentRunId: null,
          lastActivityAt: expect.any(String),
          activeNodes: [],
          queuedNodes: [],
          origin: null,
          subject: 'Fix the login form',
          owner: 'reachable',
          spend: { usd: null, inputTokens: null, outputTokens: null },
          operatorPause: null,
          stopRequested: null,
        });
        expect(await host.call('runCancel', { run: found?.id })).toMatchObject({
          ok: true,
          result: { runs: [{ runId: started, stop: 'stopping' }] },
        });
        // The run records its own end at its next status check; until then the list says so.
        const asked = (await list({ status: ['running'] })).runs.find(run => run.id === started);
        expect(asked?.stopRequested).toMatchObject({ at: expect.any(String) });
      } finally {
        await owner.close();
      }
      await host.store.cancelWorkflowRun(started);
      expect(ids((await list({ status: ['cancelled'] })).runs)).toContain(started);
    });

    test("a listed run names its item's recorded pull request", async () => {
      const id = await running({ item_key: 'proposed' });
      // Out of the current second, which the paging test below needs for itself.
      await startedAt([id], '2026-01-01 00:00:00');
      const url = 'https://forge.test/o/r/pull/12';
      const target = { project: project.id, item: 'proposed', change: url };
      const pullRequest = async () =>
        (await list({ limit: 500 })).runs.find(run => run.id === id)?.item?.pullRequest;
      expect(await pullRequest()).toBeNull();
      expect((await host.call('itemChangeRecord', { ...target, number: 12 })).ok).toBe(true);
      expect(await pullRequest()).toEqual({ url, number: 12, merged: false });
      const merge = { ...target, at: '2026-12-01T10:00:00Z' };
      expect((await host.call('itemMergeRecord', merge)).ok).toBe(true);
      expect(await pullRequest()).toEqual({ url, number: 12, merged: true });
    });

    test('every surface answers with the document core returns', async () => {
      for (const input of [
        { project: project.id, limit: 3 },
        { project: project.id, open: true },
        { all: true, status: ['failed', 'completed'], limit: 500 },
      ]) {
        const direct = await invokeOperation(
          operatorOperations.runList,
          host.deps,
          input,
          { kind: 'operator' },
          'conformance'
        );
        expect(await host.call('runList', input)).toEqual(JSON.parse(JSON.stringify(direct)));
      }
    });

    test('names the project by id, name or key, and refuses one it cannot tell', async () => {
      const byId = await list();
      expect(byId.project).toEqual(project);
      for (const spec of [project.name, project.key])
        expect(await list({ project: spec })).toEqual(byId);
      expect((await list({ project: undefined, all: true })).project).toBeNull();

      const { pool } = await import('../db/connection');
      for (const id of ['listed-twin-a', 'listed-twin-b'])
        await pool.query(
          "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, 'listed-twin', $2)",
          [id, join(host.home, id)]
        );
      expect(await host.call('runList', { project: 'listed-twin' })).toMatchObject({
        refusal: { code: 'project_ambiguous', candidates: [{}, {}] },
      });
      await pool.query("DELETE FROM remote_agent_codebases WHERE name = 'listed-twin'");
      expect(await host.call('runList', { project: 'nowhere' })).toMatchObject({
        refusal: { code: 'unknown_project' },
      });
    });

    test('next leads to each run once, over one start instant and a run that starts meanwhile', async () => {
      const before = ids((await list({ limit: 500 })).runs);
      expect(before).toEqual(expect.arrayContaining([...sameInstant, ...openRuns]));
      let meanwhile = '';
      const seen = await walk({ limit: 2 }, async () => {
        meanwhile = await failed({ item_key: 'meanwhile' });
      });
      expect(seen).toEqual(before);

      // The new run is open too. SQLite holds whole seconds, so it is set apart from the next one.
      await startedAt([meanwhile], '2026-01-04 00:00:00');
      const open = await walk({ open: true, limit: 1 }, async () => {
        await failed();
      });
      expect(open).toEqual([meanwhile, ...openRuns]);

      // Several statuses, on every page: each run in one of them, in the order of the whole list.
      const all = (await list({ limit: 500 })).runs;
      const statuses = ['failed', 'running'];
      const matching = ids(all.filter(run => statuses.includes(run.status)));
      expect(matching.length).toBeLessThan(all.length);
      for (const status of statuses)
        expect(all.filter(run => run.status === status).length).toBeGreaterThan(2);
      expect(await walk({ status: statuses, limit: 2 })).toEqual(matching);
    });

    test('open counts every open run past the page, and counts stays every run by status', async () => {
      const all = await list({ limit: 500 });
      const open = await list({ open: true, limit: 1 });
      expect(open.runs).toHaveLength(1);
      expect(open.total).toBe((await walk({ open: true })).length);
      expect(open.total).toBeLessThan(open.counts.failed);
      expect(open.counts).toEqual(all.counts);
      expect(all.total).toBe(all.runs.length);
      expect((await list({ status: ['failed', 'running'], limit: 1 })).total).toBe(
        all.counts.failed + all.counts.running
      );
    });

    test('carries nothing of the stored row that the shape does not name', async () => {
      const { pool } = await import('../db/connection');
      const conversation = 'listed-private-conversation';
      await pool.query(
        "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ($1, 'web', 'listed-private-chat')",
        [conversation]
      );
      const user = await host.users.findOrCreateUserByPlatformIdentity('web', 'listed-starter');
      const id = await running({
        origin: { conversationId: conversation, userId: user?.id },
        user_message: 'Say hello\nsecond-line-marker',
        working_path: '/listed-working-path',
        metadata: { inputs: { token: 'listed-metadata-marker' }, total_cost_usd: 1.5 },
      });
      const stored = await host.store.getWorkflowRun(id);
      expect([stored?.conversation_id, stored?.user_id]).toEqual([conversation, user?.id]);
      const listed = (await list({ limit: 500 })).runs.find(run => run.id === id);
      expect(listed).toMatchObject({ id, subject: 'Say hello', spend: { usd: 1.5 } });
      const text = JSON.stringify(listed);
      for (const held of [
        conversation,
        'listed-private-chat',
        user?.id,
        'second-line-marker',
        '/listed-working-path',
        'listed-metadata-marker',
      ])
        expect(text).not.toContain(String(held));
    });

    test('refuses a contradictory filter, a page over the limit and a next it did not give', async () => {
      const scope = { project: project.id };
      for (const input of [
        { ...scope, all: true },
        { ...scope, open: true, status: ['failed'] },
        { ...scope, limit: 501 },
        { ...scope, limit: 0 },
        { ...scope, status: ['done'] },
        { ...scope, after: 'not-a-place' },
      ])
        expect(await host.call('runList', input), JSON.stringify(input)).toMatchObject({
          refusal: { code: 'input_invalid' },
        });
    });

    test('an unknown run is refused with the read that finds one', async () => {
      const unknown = await host.call('runCancel', { run: 'no-such-run' });
      expect(unknown).toMatchObject({
        refusal: { code: 'unknown_run', message: expect.stringContaining('runList') },
      });
      const item = await host.call('runCancel', { project: project.id, item: 'no-such-item' });
      expect(item).toMatchObject({
        refusal: { code: 'unknown_item', message: expect.stringMatching(/itemList.*runList/) },
      });
    });

    if (host.signsIn)
      test("a member reads the list an admin reads, and may not cancel another user's run", async () => {
        const other = await host.users.findOrCreateUserByPlatformIdentity('web', 'listed-other');
        const theirs = await running({ origin: { userId: other?.id } });
        const member = await signedIn(host, 'member');
        const admin = await signedIn(host, 'admin');
        const input = { project: project.id, limit: 500 };
        const asMember = await host.callAs(member, 'runList', input);
        expect(asMember).toEqual(await host.callAs(admin, 'runList', input));
        expect(ids(listOf(asMember).runs)).toContain(theirs);
        expect(await host.callAs(member, 'runCancel', { run: theirs })).toMatchObject({
          refusal: { code: 'not_permitted' },
        });
      });
  });
}

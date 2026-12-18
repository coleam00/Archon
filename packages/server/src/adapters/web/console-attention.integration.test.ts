import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { OpenAPIHono } from '@hono/zod-openapi';
import { closeDatabase, resetDatabase } from '@archon/core/db/connection';
import { ConversationLockManager } from '@archon/core/utils/conversation-lock';
import { listWorkflowEvents } from '@archon/core/db/workflow-events';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { removeTempTree, testTimeout } from '@archon/paths/test-utils';
import { registerApiRoutes } from '../../routes/api';
import { runsNeedingAttentionResponseSchema } from '../../routes/schemas/workflow.schemas';
import { WebAdapter } from '../web';
import { DashboardEventPoller } from './dashboard-event-poller';
import { MessagePersistence } from './persistence';
import { SSETransport, DASHBOARD_STREAM } from './transport';
import { mapWorkflowEventRow, WorkflowEventBridge } from './workflow-bridge';

test(
  'an open dashboard observes the attention wait of a run a detached CLI started',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-console-attention-')));
    const savedHome = process.env.ARCHON_HOME;
    const savedDatabase = process.env.DATABASE_URL;
    process.env.ARCHON_HOME = join(root, 'home');
    process.env.DATABASE_URL = '';
    resetDatabase();
    const transport = new SSETransport();
    const poller = new DashboardEventPoller(createWorkflowStore());
    const app = new OpenAPIHono();
    const adapter = new WebAdapter(
      transport,
      new MessagePersistence((id, event) => transport.emit(id, event)),
      new WorkflowEventBridge(transport)
    );
    registerApiRoutes(app, adapter, new ConversationLockManager());
    const observed = new Map<string, { kind: string; occurrence?: string }>();
    const observerErrors: unknown[] = [];
    const frames: string[] = [];
    transport.registerStream(DASHBOARD_STREAM, {
      closed: false,
      close: async () => {},
      writeSSE: async ({ data }) => {
        frames.push(data);
        const event: unknown = JSON.parse(data);
        if (
          typeof event !== 'object' ||
          event === null ||
          !('type' in event) ||
          event.type !== 'workflow_status' ||
          !('status' in event) ||
          event.status !== 'paused'
        )
          return;
        try {
          const response = await app.request('/api/runs/attention');
          expect(response.status).toBe(200);
          const inbox = runsNeedingAttentionResponseSchema.parse(await response.json());
          for (const run of inbox.runs) {
            const attention = run.attention;
            if (attention?.kind === 'attention') {
              if (!observed.has(run.workflow_name))
                observed.set(run.workflow_name, {
                  kind: attention.kind,
                  occurrence: attention.occurrence,
                });
            }
          }
        } catch (error) {
          observerErrors.push(error);
        }
      },
    });
    // A short poll keeps the wait for the other process's write well under a second.
    await poller.start(transport, 50);
    try {
      expect(
        runsNeedingAttentionResponseSchema.parse(
          await (await app.request('/api/runs/attention')).json()
        ).runs
      ).toEqual([]);
      const name = 'runtime-attention';
      const project = join(root, name);
      await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
      await writeFile(
        join(project, '.archon', 'workflows', `${name}.yaml`),
        `name: ${name}\ndescription: Console cross-process proof\nnodes:\n  - id: hold\n    wait:\n      attention: Rotate then resume\n`
      );
      // The project is registered first, then started detached: `--no-follow` returns once
      // the start is admitted, and the run continues in its own executor process.
      const cli = (args: string[]) =>
        Bun.spawn(
          [process.execPath, resolve(import.meta.dir, '../../../../cli/src/cli.ts'), ...args],
          {
            cwd: project,
            env: { ...process.env, DATABASE_URL: '', ARCHON_DISABLE_TELEMETRY: 'true' },
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
          }
        );
      const added = cli(['project', 'add', '--path', project, '--folder', '--name', name]);
      expect(await added.exited, await new Response(added.stderr).text()).toBe(0);
      const child = cli([
        ...['workflow', 'run', '--workflow', name, '--project', name, '--no-follow', '--json'],
        ...['--message', 'Verify console attention against a scratch install.'],
      ]);
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect({ exit, stderr }).toMatchObject({ exit: 0 });
      const { runId } = JSON.parse(stdout) as { runId: string };
      expect(runId).toEqual(expect.any(String));
      const deadline = Date.now() + 15_000;
      while (!observed.has(name) && observerErrors.length === 0 && Date.now() < deadline)
        await Bun.sleep(20);
      expect(observerErrors).toEqual([]);
      expect(observed.get(name)).toMatchObject({
        kind: 'attention',
        occurrence: expect.any(String),
      });
      // The launcher returns before the detached worker finishes writing. Its last row is
      // the wait node's suspension; once that is stored the run's rows are final.
      const rowsDeadline = Date.now() + 15_000;
      let rows = await listWorkflowEvents(runId);
      while (
        !rows.some(row => row.event_type === 'node_suspended' && row.step_name === 'hold') &&
        Date.now() < rowsDeadline
      ) {
        await Bun.sleep(20);
        rows = await listWorkflowEvents(runId);
      }
      const shape = (frame: string): unknown => {
        const { timestamp: _, ...rest } = JSON.parse(frame) as Record<string, unknown>;
        return rest;
      };
      const expected = rows
        .map(row => mapWorkflowEventRow(row))
        .filter(frame => frame !== null)
        .map(shape);
      expect(expected.at(-1)).toMatchObject({ type: 'workflow_status', status: 'paused' });
      const runFrames = (): unknown[] =>
        frames.map(shape).filter(frame => (frame as { runId?: string }).runId === runId);
      // Then wait for the interval-driven poller to deliver them. A duplicate reaches the
      // count early and fails the exact comparison below.
      const framesDeadline = Date.now() + 15_000;
      while (runFrames().length < expected.length && Date.now() < framesDeadline)
        await Bun.sleep(20);
      expect(runFrames()).toEqual(expected);
    } finally {
      poller.stop();
      transport.stop();
      await closeDatabase();
      if (savedHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = savedHome;
      if (savedDatabase === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = savedDatabase;
      await removeTempTree(root);
    }
  },
  testTimeout(60_000)
);

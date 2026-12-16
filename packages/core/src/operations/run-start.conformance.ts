/**
 * The start operation's conformance fixtures: every surface (core called directly, the CLI,
 * HTTP, chat's operation tools) runs them through its own transport, from
 * `runOperatorConformance`, and must return the same result, or the same refusal, for the same
 * input. Each surface's `started` hook is the conformance one: it prepares and admits the start
 * on the conformance host, and nothing executes the admitted run.
 *
 * The starts are in a folder project of their own, read in place, so preparation needs no git.
 */
import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CONFORMANCE_OPERATOR,
  type ConformanceHost,
  type SurfaceOutcome,
} from './operation.conformance';
import { signedIn } from './operator-permissions.conformance';
import type { RunStartRefusal } from './run-start-operation';

const PROBE = (name: string) => `name: ${name}
description: start probe
inputs:
  note: { required: true }
nodes:
  - id: hold
    wait: { attention: hold, form: approval }
`;

const PROJECT = 'start-conformance';

/** The start operation's fixtures, over the install `host` opens. */
export function runStartConformance(host: ConformanceHost): void {
  describe('run start', () => {
    const { call } = host;

    let opened: Promise<{ codebaseId: string; dir: string }> | undefined;
    let workflows = 0;
    /**
     * A fresh workflow in the start project. Each admitted start is left pending on its
     * workflow's slot, so each case starts a workflow of its own.
     */
    async function newWorkflow(): Promise<{ codebaseId: string; workflow: string }> {
      opened ??= (async () => {
        const dir = join(host.home, 'start-project');
        await mkdir(join(dir, '.archon', 'workflows'), { recursive: true });
        const { createCodebase } = await import('../db/codebases');
        const codebase = await createCodebase({ name: PROJECT, default_cwd: dir, kind: 'folder' });
        return { codebaseId: codebase.id, dir };
      })();
      const { codebaseId, dir } = await opened;
      workflows += 1;
      const workflow = `start-${String(workflows)}`;
      await writeFile(join(dir, '.archon', 'workflows', `${workflow}.yaml`), PROBE(workflow));
      return { codebaseId, workflow };
    }

    // The message is prose for whoever reads it, so only its presence is compared.
    const refused = (code: RunStartRefusal['code'], fields: object = {}): SurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String), ...fields } as RunStartRefusal,
    });

    const startedAs = (workflowName: string, status: 'admitted' | 'queued'): SurfaceOutcome => ({
      ok: true,
      result: {
        receiptId: expect.any(String),
        workflowName,
        status,
        runId: expect.any(String),
        start: expect.objectContaining({ outcome: 'matched' }),
      },
    });

    /** The run a start admitted, as its row and its start request read. */
    async function admitted(outcome: SurfaceOutcome) {
      const runId = outcome.ok ? ((outcome.result as { runId: string }).runId ?? '') : '';
      const run = await host.store.getWorkflowRun(runId);
      const request = await host.store.getResourceStartRequest(runId);
      return { run, launch: request?.launch, status: request?.status };
    }

    /** Cancel a pending run nothing executes, so it no longer holds its workflow's slot. */
    async function release(outcome: SurfaceOutcome): Promise<void> {
      const { run } = await admitted(outcome);
      if (run !== null) await host.store.cancelWorkflowRun(run.id);
    }

    test('an operator start is admitted, names its run, and runs as the install operator user', async () => {
      const { codebaseId, workflow } = await newWorkflow();
      const outcome = await call('runStart', {
        workflow,
        project: PROJECT,
        item: 'start-item',
        message: 'the message',
        inputs: { note: 'x' },
        config: { docs: { path: 'start-docs' } },
        conversation: 'caller-conversation',
      });
      expect(outcome).toEqual(startedAs(workflow, 'admitted'));
      const { run, launch, status } = await admitted(outcome);
      expect(status).toBe('admitted');
      const operator = await host.users.findOrCreateUserByPlatformIdentity(
        'cli',
        CONFORMANCE_OPERATOR
      );
      expect(run).toMatchObject({
        workflow_name: workflow,
        user_message: 'the message',
        status: 'pending',
        codebase_id: codebaseId,
      });
      expect(run?.origin?.userId).toBe(operator?.id);
      expect(run?.item_id).not.toBeNull();
      expect(run?.metadata).toMatchObject({
        inputs: { note: 'x' },
        run_config: { source: { label: 'inline' }, keys: ['docs.path'] },
      });
      expect(launch?.execution.conversationId).toBe('caller-conversation');
      await release(outcome);
    });

    test('a start behind a run holding its slot is queued and names its run', async () => {
      const { workflow } = await newWorkflow();
      const first = await call('runStart', { workflow, project: PROJECT, inputs: { note: 'x' } });
      expect(first).toEqual(startedAs(workflow, 'admitted'));
      const second = await call('runStart', { workflow, project: PROJECT, inputs: { note: 'y' } });
      expect(second).toEqual(startedAs(workflow, 'queued'));
      await release(first);
    });

    test('a start that supersedes an ended run is recorded as replacing it, on its item', async () => {
      const { workflow } = await newWorkflow();
      const first = await call('runStart', {
        workflow,
        project: PROJECT,
        item: 'superseded-item',
        inputs: { note: 'x' },
      });
      const { run: ended } = await admitted(first);
      if (ended === null) throw new Error('The first start admitted no run.');
      await host.store.cancelWorkflowRun(ended.id);
      const outcome = await call('runStart', {
        workflow,
        project: PROJECT,
        supersedes: ended.id,
        inputs: { note: 'y' },
      });
      expect(outcome).toEqual(startedAs(workflow, 'admitted'));
      const { run } = await admitted(outcome);
      expect(run).toMatchObject({ adopted_from_run_id: ended.id, item_id: ended.item_id });
      expect(run?.metadata).toMatchObject({ continuation: { mode: 'supersede' } });
      await release(outcome);
    });

    test('a workflow the project does not have is refused unknown_workflow', async () => {
      await newWorkflow();
      expect(await call('runStart', { workflow: 'no-such-workflow', project: PROJECT })).toEqual(
        refused('unknown_workflow', { receiptId: expect.any(String) })
      );
    });

    test('a required input with no value is refused missing_inputs, naming it', async () => {
      const { workflow } = await newWorkflow();
      expect(await call('runStart', { workflow, project: PROJECT })).toEqual(
        refused('missing_inputs', { receiptId: expect.any(String), inputs: ['note'] })
      );
    });

    test('a project that names nothing, or several, is refused before anything is written', async () => {
      const { workflow } = await newWorkflow();
      expect(await call('runStart', { workflow, project: 'no-such-project' })).toEqual(
        refused('unknown_project')
      );
      // Registration refuses a second project of the same name; an install from before it can
      // still hold two, so the rows go in directly.
      const { getDatabase } = await import('../db/connection');
      for (const id of ['start-twin-a', 'start-twin-b'])
        await getDatabase().query(
          "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, 'start-twin', $2)",
          [id, join(host.home, id)]
        );
      expect(await call('runStart', { workflow, project: 'start-twin' })).toEqual(
        refused('project_ambiguous', { candidates: expect.any(Array) })
      );
    });

    test('a continuation that cannot be taken, and a config run that names nothing, are refused', async () => {
      const { workflow } = await newWorkflow();
      expect(
        await call('runStart', { workflow, project: PROJECT, supersedes: 'ffffffff' })
      ).toEqual(refused('continuation_refused'));
      expect(
        await call('runStart', { workflow, project: PROJECT, configFromRun: 'ffffffff' })
      ).toEqual(refused('unknown_run'));
    });

    test('an input that is no start is refused input_invalid', async () => {
      const { workflow } = await newWorkflow();
      for (const input of [
        { workflow, project: PROJECT, branch: 'b', noWorktree: true },
        { workflow, project: PROJECT, adopt: 'a', supersedes: 'b' },
        { workflow, project: PROJECT, config: { configPath: '/etc/passwd' } },
        { workflow, project: PROJECT, model: { '@': 'x' } },
        { project: PROJECT },
      ])
        expect(await call('runStart', input)).toEqual(refused('input_invalid'));
    });

    if (host.signsIn)
      test("a member who continues another user's run is refused not_permitted", async () => {
        const { workflow } = await newWorkflow();
        const first = await call('runStart', { workflow, project: PROJECT, inputs: { note: 'x' } });
        const { run } = await admitted(first);
        if (run === null) throw new Error('The first start admitted no run.');
        await host.store.cancelWorkflowRun(run.id);
        const member = await signedIn(host, 'member');
        expect(
          await host.callAs(member, 'runStart', {
            workflow,
            project: PROJECT,
            supersedes: run.id,
            inputs: { note: 'y' },
          })
        ).toEqual(refused('not_permitted'));
      });
  });
}

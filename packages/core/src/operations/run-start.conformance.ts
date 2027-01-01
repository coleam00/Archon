/**
 * The start operation's conformance fixtures: every surface (core called directly, the CLI,
 * HTTP, chat's operation tools) runs them through its own transport, from
 * `runOperatorConformance`, and must return the same result, or the same refusal, for the same
 * input. Each surface's `started` hook is the conformance one: it prepares and admits the start
 * on the conformance host, and nothing executes the admitted run.
 *
 * The starts are in a git project of their own, each in a worktree it is promised at admission;
 * nothing executes, so no worktree is cut.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readSubrunMetadata } from '@archon/workflows/schemas/run-metadata';
import { missingInputsText } from '@archon/workflows/workflow-inputs';
import {
  CONFORMANCE_OPERATOR,
  type ConformanceHost,
  type SurfaceOutcome,
} from './operation.conformance';
import { signedIn } from './operator-permissions.conformance';
import type { RunStartRefusal } from './run-start-operation';

/** The probe workflow, with `resource` declared when it holds a named slot. */
const PROBE = (name: string, resource = '') => `name: ${name}
description: start probe
${resource}inputs:
  note: { required: true }
nodes:
  - id: hold
    wait: { attention: hold, form: approval }
`;

/** A workflow that leaves asks on its run's item, so it runs on an item. */
const ASKS = (name: string) => `name: ${name}
description: start probe that runs on an item
returns: { node: decide, asks: asks }
nodes:
  - id: decide
    bash: echo '{}'
    output_format: { type: object, properties: {} }
`;

/** A workflow with a required input and one with a default. */
const DEFAULTED = (name: string) => `name: ${name}
description: start probe with a defaulted input
inputs:
  issue: { required: true }
  target: { default: staging }
nodes:
  - id: hold
    wait: { attention: hold, form: approval }
`;

/** A workflow whose required input the message fills. */
const NEEDS_MESSAGE = (name: string) => `name: ${name}
description: start probe that needs a message
inputs:
  task: { required: true, from: message, description: The bug to fix }
nodes:
  - id: hold
    wait: { attention: hold, form: approval }
`;

const PROJECT = 'start-conformance';
/** A workflow that declares no `resource:`, as no bundled workflow does. */
const WORKFLOW = 'start-probe';
/** A workflow whose starts share the slot its `resource:` names. */
const SLOTTED = 'start-slotted';
/** A workflow that runs on an item. */
const ON_ITEM = 'start-on-item';
/** A workflow with a required input and one with a default. */
const TWO_INPUTS = 'start-two-inputs';
/** A workflow that needs a message. */
const MESSAGE = 'start-message';

/** The start operation's fixtures, over the install `host` opens. */
export function runStartConformance(host: ConformanceHost): void {
  describe('run start', () => {
    const { call } = host;

    let opened: Promise<{ codebaseId: string }> | undefined;
    /**
     * The start project: a git checkout with both probe workflows committed on main, so a start
     * gets a worktree of its own, as one in a repository project does.
     */
    function project(): Promise<{ codebaseId: string }> {
      opened ??= (async () => {
        const dir = join(host.home, 'start-project');
        const workflows = join(dir, '.archon', 'workflows');
        await mkdir(workflows, { recursive: true });
        await writeFile(join(workflows, `${WORKFLOW}.yaml`), PROBE(WORKFLOW));
        await writeFile(
          join(workflows, `${SLOTTED}.yaml`),
          PROBE(SLOTTED, 'resource: start-slot\n')
        );
        await writeFile(join(workflows, `${ON_ITEM}.yaml`), ASKS(ON_ITEM));
        await writeFile(join(workflows, `${TWO_INPUTS}.yaml`), DEFAULTED(TWO_INPUTS));
        await writeFile(join(workflows, `${MESSAGE}.yaml`), NEEDS_MESSAGE(MESSAGE));
        const git = (...args: string[]) =>
          execFileSync('git', [
            '-C',
            dir,
            '-c',
            'user.email=t@e.com',
            '-c',
            'user.name=T',
            ...args,
          ]);
        git('init', '-q', '-b', 'main');
        git('add', '.');
        git('commit', '-q', '-m', 'probes');
        const { createCodebase } = await import('../db/codebases');
        const codebase = await createCodebase({ name: PROJECT, default_cwd: dir });
        return { codebaseId: codebase.id };
      })();
      return opened;
    }

    let conversations = 0;
    /** A conversation on `platform`, owned by the web user `webIdentity` names, if any. */
    async function conversation(platform: string, webIdentity?: string): Promise<string> {
      conversations += 1;
      const id = `start-conversation-${String(conversations)}`;
      const owner =
        webIdentity === undefined
          ? undefined
          : await host.users.findUserByPlatformIdentity('web', webIdentity);
      const { getDatabase } = await import('../db/connection');
      await getDatabase().query(
        'INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, user_id) VALUES ($1, $2, $1, $3)',
        [id, platform, owner?.id ?? null]
      );
      return id;
    }

    // The message is prose for whoever reads it, so only its presence is compared.
    const refused = (code: RunStartRefusal['code'], fields: object = {}): SurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String), ...fields } as RunStartRefusal,
    });

    const startedAs = (workflowName: string, status: 'admitted' | 'queued'): SurfaceOutcome => ({
      ok: true,
      result: {
        startId: expect.any(String),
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

    /** Cancel a pending run nothing executes, so it holds no slot and is no item's live run. */
    async function release(outcome: SurfaceOutcome): Promise<void> {
      const { run } = await admitted(outcome);
      if (run !== null) await host.store.cancelWorkflowRun(run.id);
    }

    test('an operator start is admitted, names its run, and runs as the install operator user', async () => {
      const { codebaseId } = await project();
      const workflow = WORKFLOW;
      const chat = await conversation('web');
      const outcome = await call('runStart', {
        workflow,
        project: PROJECT,
        item: 'start-item',
        message: 'the message',
        inputs: { note: 'x' },
        config: { docs: { path: 'start-docs' } },
        conversation: chat,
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
      // The conversation it names is the run's, which the delivery streams into.
      expect(run?.conversation_id).toBe(chat);
      expect(run?.item_id).not.toBeNull();
      expect(run?.metadata).toMatchObject({
        inputs: { note: 'x' },
        run_config: { source: { label: 'inline' }, keys: ['docs.path'] },
      });
      expect(launch?.execution.conversationId).toBe(chat);
      await release(outcome);
    });

    test('starts of a workflow that declares no resource wait behind nothing, as hand starts do', async () => {
      await project();
      const start = (item: string) =>
        call('runStart', { workflow: WORKFLOW, project: PROJECT, item, inputs: { note: item } });
      const first = await start('same-workflow-a');
      const second = await start('same-workflow-b');
      expect(first).toEqual(startedAs(WORKFLOW, 'admitted'));
      expect(second).toEqual(startedAs(WORKFLOW, 'admitted'));
      // Each holds a slot of its own, which the capacity listing leaves out as the engine's.
      const listed = (await host.store.listResourceSlots()).map(slot => slot.resource);
      expect(listed.filter(resource => resource.startsWith('start:'))).toEqual([]);
      await release(first);
      await release(second);
    });

    test("a start behind a run holding its workflow's declared resource is queued and names its run", async () => {
      await project();
      const start = (note: string) =>
        call('runStart', { workflow: SLOTTED, project: PROJECT, inputs: { note } });
      const first = await start('x');
      expect(first).toEqual(startedAs(SLOTTED, 'admitted'));
      const second = await start('y');
      expect(second).toEqual(startedAs(SLOTTED, 'queued'));
      await release(first);
      await host.deps.drainQueuedStarts();
      await release(second);
    });

    test('a start a hold keeps is withdrawn by the receipt it printed, and does not run once the hold goes', async () => {
      const { codebaseId } = await project();
      const start = (item: string) =>
        call('runStart', { workflow: WORKFLOW, project: PROJECT, item, inputs: { note: 'x' } });
      expect(await call('holdSet', { project: PROJECT })).toMatchObject({ ok: true });
      const dropped = await start('held-dropped');
      const kept = await start('held-kept');
      expect(dropped).toMatchObject({ ok: true, result: { status: 'pending', runId: null } });
      const receiptOf = (outcome: SurfaceOutcome): string =>
        outcome.ok ? (outcome.result as { receiptId: string }).receiptId : '';
      const receiptId = receiptOf(dropped);
      const before = await host.store.getStartReceipt(receiptId);
      const bindingId = before?.bindings[0]?.bindingId ?? '';

      expect(await call('startWithdraw', { start: receiptId })).toEqual({
        ok: true,
        result: {
          startId: before?.bindings[0]?.startId,
          receiptId,
          bindingId,
          source: 'not_captured',
          from: 'unprepared',
        },
      });
      expect(await call('startWithdraw', { start: receiptId })).toEqual({
        ok: false,
        refusal: {
          code: 'not_queued',
          message: expect.stringContaining(`binding ${bindingId} was already withdrawn`),
        },
      });

      // The withdrawal of the hold drains the host: the other start is admitted, this one is not.
      expect(await call('holdWithdraw', { project: PROJECT })).toMatchObject({ ok: true });
      const requestOf = async (id: string) =>
        (await host.store.getStartReceipt(id))?.bindings[0]?.requestStatus;
      expect(await requestOf(receiptOf(kept))).toBe('admitted');
      expect((await host.store.getStartReceipt(receiptId))?.bindings).toMatchObject([
        { status: 'complete', withdrawn: true, requestStatus: null, disposition: null },
      ]);
      const { getCodebase } = await import('../db/codebases');
      const { projectKeyForCodebase } = await import('@archon/paths');
      const { attentionQueueSource } = await import('./attention-queue');
      const { createWorkflowHostStore } = await import('../workflows/sql-host');
      const { readItem } = await import('@archon/workflows/item-read');
      const codebase = await getCodebase(codebaseId);
      if (codebase === null) throw new Error('the start project is gone');
      const read = await readItem(
        attentionQueueSource(host.store, createWorkflowHostStore().isolation),
        projectKeyForCodebase(codebase, codebase.default_cwd),
        'held-dropped'
      );
      expect(read).toMatchObject({
        runs: [],
        queued: [],
        held: [],
        withdrawn: [{ receiptId, bindingId, workflow: WORKFLOW }],
        standing: { state: 'resting' },
      });
      const runId = (await host.store.getStartReceipt(receiptOf(kept)))?.bindings[0]?.disposition
        ?.requestId;
      if (runId !== undefined) await host.store.cancelWorkflowRun(runId);
    });

    test('a start that supersedes an ended run is recorded as replacing it, on its item', async () => {
      await project();
      const workflow = WORKFLOW;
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

    /** Start with `input`, end the run it admits, and give that run's id, message and inputs. */
    async function endedWith(
      input: object
    ): Promise<{ id: string; message: string; inputs: unknown }> {
      const outcome = await call('runStart', { project: PROJECT, ...input });
      expect(outcome).toMatchObject({ ok: true, result: { status: 'admitted' } });
      const { run } = await admitted(outcome);
      if (run === null) throw new Error('The start admitted no run.');
      await release(outcome);
      const { inputs } = readSubrunMetadata(run.metadata);
      return { id: run.id, message: run.user_message, inputs };
    }

    test('a start that supersedes a run of the same workflow takes over its inputs, less those it gives', async () => {
      await project();
      const first = await endedWith({ workflow: TWO_INPUTS, inputs: { issue: 7, target: 'prod' } });
      const again = { workflow: TWO_INPUTS, supersedes: first.id };
      expect((await endedWith(again)).inputs).toEqual(first.inputs);
      expect((await endedWith({ ...again, inputs: { issue: 8 } })).inputs).toEqual({
        issue: 8,
        target: 'prod',
      });
    });

    test('a start that supersedes a run of another workflow takes over no inputs', async () => {
      await project();
      const { id } = await endedWith({ workflow: TWO_INPUTS, inputs: { issue: 7 } });
      const other = { workflow: WORKFLOW, supersedes: id, inputs: { note: 'x' } };
      expect((await endedWith(other)).inputs).toEqual({ note: 'x' });
    });

    test('a workflow the project does not have is refused unknown_workflow', async () => {
      await project();
      expect(await call('runStart', { workflow: 'no-such-workflow', project: PROJECT })).toEqual(
        refused('unknown_workflow', { startId: expect.any(String), receiptId: expect.any(String) })
      );
    });

    test('a required input with no value is refused missing_inputs, naming it', async () => {
      await project();
      const workflow = WORKFLOW;
      expect(await call('runStart', { workflow, project: PROJECT })).toEqual(
        refused('missing_inputs', {
          startId: expect.any(String),
          receiptId: expect.any(String),
          inputs: ['note'],
        })
      );
    });

    /** How many runs of `workflow` exist, in any status. */
    async function runsOf(workflow: string): Promise<number> {
      const { getDatabase } = await import('../db/connection');
      const runs = await getDatabase().query(
        'SELECT id FROM remote_agent_workflow_runs WHERE workflow_name = $1',
        [workflow]
      );
      return runs.rows.length;
    }

    test('a workflow that needs a message is refused without one, naming how to give it, and no run exists', async () => {
      await project();
      const start = { workflow: MESSAGE, project: PROJECT };
      const text = missingInputsText(
        { name: MESSAGE, inputs: { task: { from: 'message', description: 'The bug to fix' } } },
        ['task'],
        () => ''
      );
      for (const given of [{}, { message: '' }, { message: ' \n ' }, { inputs: { task: ' ' } }])
        expect(await call('runStart', { ...start, ...given })).toEqual(
          refused('missing_inputs', {
            startId: expect.any(String),
            receiptId: expect.any(String),
            inputs: ['task'],
            message: text,
          })
        );
      expect(
        await call('runStart', { ...start, message: 'a', inputs: { task: 'b' } })
      ).toMatchObject({
        refusal: { code: 'refused', reason: expect.stringContaining('not both') },
      });
      expect(await runsOf(MESSAGE)).toBe(0);
    });

    test('a workflow that needs a message starts with one, or with its input given directly', async () => {
      await project();
      const start = { workflow: MESSAGE, project: PROJECT };
      for (const given of [{ message: 'the bug' }, { inputs: { task: 'the bug' } }]) {
        const outcome = await call('runStart', { ...start, ...given });
        expect(outcome).toEqual(startedAs(MESSAGE, 'admitted'));
        const { run } = await admitted(outcome);
        expect(run?.user_message).toBe(given.message ?? '');
        expect(run?.metadata).toMatchObject({ inputs: { task: 'the bug' } });
        await release(outcome);
      }
    });

    test('a message given to a superseding start replaces the one the earlier run was given', async () => {
      await project();
      const first = await endedWith({ workflow: MESSAGE, message: 'the bug' });
      const again = { workflow: MESSAGE, project: PROJECT, supersedes: first.id };
      expect(await endedWith(again)).toMatchObject({ message: '', inputs: { task: 'the bug' } });
      expect((await endedWith({ ...again, message: 'other' })).inputs).toEqual({ task: 'other' });
      expect(
        await call('runStart', { ...again, message: 'a', inputs: { task: 'b' } })
      ).toMatchObject({ ok: false, refusal: { code: 'refused' } });
    });

    test('a workflow that asks for no message starts with an empty one', async () => {
      await project();
      const outcome = await call('runStart', {
        workflow: WORKFLOW,
        project: PROJECT,
        message: '',
        inputs: { note: 'x' },
      });
      expect(outcome).toEqual(startedAs(WORKFLOW, 'admitted'));
      await release(outcome);
    });

    test('a start with no item of a workflow that runs on one is refused item_missing, and no run exists', async () => {
      await project();
      expect(await call('runStart', { workflow: ON_ITEM, project: PROJECT })).toEqual(
        refused('refused', {
          startId: expect.any(String),
          receiptId: expect.any(String),
          // The next step is the start as given, never a partial command; the cause comes last.
          message: expect.stringMatching(
            /start it again with runStart and the same input \(on the CLI: `archon workflow run` with the same flags\)\. The cause: .*Workflow 'start-on-item' declares/
          ),
          reason: expect.stringContaining(
            `Workflow '${ON_ITEM}' declares returns.asks 'asks', so it runs on an item: start it on an item (on the CLI: \`--item <key>\`)`
          ),
          refusal: expect.objectContaining({ reason: 'item_missing' }),
        })
      );
      expect(await runsOf(ON_ITEM)).toBe(0);
    });

    test('a project that names nothing, or several, is refused before anything is written', async () => {
      await project();
      const workflow = WORKFLOW;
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

    test('a container asked of a git project reaches the drain, which refuses it', async () => {
      await project();
      const outcome = await call('runStart', {
        workflow: WORKFLOW,
        project: PROJECT,
        inputs: { note: 'x' },
        container: true,
      });
      expect(outcome).toEqual(
        refused('refused', {
          startId: expect.any(String),
          receiptId: expect.any(String),
          reason: expect.stringContaining('Container isolation is for folder projects'),
          refusal: expect.objectContaining({ reason: 'launch_preparation_failed' }),
        })
      );
    });

    test('a continuation that cannot be taken, and a config run that names nothing, are refused', async () => {
      await project();
      const workflow = WORKFLOW;
      expect(
        await call('runStart', { workflow, project: PROJECT, supersedes: 'ffffffff' })
      ).toEqual(refused('continuation_refused'));
      expect(
        await call('runStart', { workflow, project: PROJECT, configFromRun: 'ffffffff' })
      ).toEqual(refused('unknown_run'));
    });

    test('an input that is no start is refused input_invalid, and nothing is recorded', async () => {
      await project();
      const receipts = async () => (await host.store.listStartReceipts()).map(({ id }) => id);
      const recorded = await receipts();
      const workflow = WORKFLOW;
      for (const input of [
        { workflow, project: PROJECT, branch: 'b', noWorktree: true },
        { workflow, project: PROJECT, adopt: 'a', supersedes: 'b' },
        { workflow, project: PROJECT, branch: 'b', container: true },
        { workflow, project: PROJECT, config: { configPath: '/etc/passwd' } },
        { workflow, project: PROJECT, model: { '@': 'x' } },
        { project: PROJECT },
        // A name no workflow can declare.
        { workflow, project: PROJECT, inputs: { note: 'x', '1x': 'v' } },
      ])
        expect(await call('runStart', input)).toEqual(refused('input_invalid'));
      expect(await receipts()).toEqual(recorded);
    });

    test('a start naming a conversation that does not exist is refused not_permitted', async () => {
      await project();
      expect(
        await call('runStart', {
          workflow: WORKFLOW,
          project: PROJECT,
          inputs: { note: 'x' },
          conversation: 'no-such-conversation',
        })
      ).toEqual(refused('not_permitted'));
    });

    if (host.signsIn)
      test("a member's start may name their own conversation, and is refused another user's as a missing one", async () => {
        await project();
        const member = await signedIn(host, 'member');
        const other = await signedIn(host, 'member');
        const start = (chat: string) =>
          host.callAs(member, 'runStart', {
            workflow: WORKFLOW,
            project: PROJECT,
            inputs: { note: 'x' },
            conversation: chat,
          });
        expect(await start(await conversation('web', other))).toEqual(refused('not_permitted'));
        const own = await start(await conversation('web', member));
        expect(own).toEqual(startedAs(WORKFLOW, 'admitted'));
        await release(own);
      });

    if (host.signsIn)
      test("a member who continues another user's run is refused not_permitted", async () => {
        await project();
        const workflow = WORKFLOW;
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

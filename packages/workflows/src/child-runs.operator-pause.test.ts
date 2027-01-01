// @archon-test-isolated
import { goneOwner, makeDeps, makePlatform, makeProvider } from './child-runs/test-utils';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { removeTempTree } from '@archon/paths/test-utils';
import { tmpdir } from 'os';
import { join } from 'path';
import { executeWorkflow } from './executor';
import { createFileWorkflowStore } from './file-store/store';
import { hydrateResumableRun } from './run-resume';
import { readRunLimit } from './node-record-reader';
import { settlingProvider } from './test-settling-provider';
import type { WorkflowDeps } from './deps';
import { ownerlessResumeCursor } from './store';
import { testRunOwnerLease } from './store-conformance/fixtures';
import { splitAttentionRead } from './schemas/attention-degraded';
import { operatorPause, type OperatorPauseRecord } from './schemas/operator-pause';
import { isWorkflowWaitContext } from './schemas/workflow-run';
import type { ResolvedWorkflow } from './schemas/workflow';
import { discoverWorkflows } from './workflow-discovery';

// An operator's pause of a run inside a fan-out, through the real executor and a file store.
// Every resume opens the store again, as a restarted server would.

const request: OperatorPauseRecord = {
  requested: {
    at: new Date().toISOString(),
    via: 'cli',
    by: { declared: 'ops' },
    byProof: 'declared',
    fromRun: null,
  },
};

type FileStore = Awaited<ReturnType<typeof createFileWorkflowStore>>;

describe('an operator pause inside a fan-out', () => {
  let cwd: string;
  let store: FileStore;
  let depsOf = makeDeps;
  const originalArchonHome = process.env.ARCHON_HOME;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'fan-operator-pause-'));
    await mkdir(join(cwd, '.archon', 'workflows'), { recursive: true });
    process.env.ARCHON_HOME = join(cwd, 'home');
    store = await openStore();
    depsOf = makeDeps;
  });

  afterEach(async () => {
    await removeTempTree(cwd);
    if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = originalArchonHome;
  });

  /**
   * A store over this test's files that asks for the pause once `pauseAfter` items started. With
   * `crash`, the pass stops for good at that item start, as when its process is killed.
   */
  async function openStore(
    pauseAfter?: number,
    crash?: { atStart: number; onCrash: () => void }
  ): Promise<FileStore> {
    const opened = await createFileWorkflowStore({ root: join(cwd, 'store') });
    let started = 0;
    const count = async (event: {
      workflow_run_id: string;
      event_type: string;
      step_name?: string;
    }) => {
      if (event.event_type !== 'node_started' || !event.step_name?.endsWith('item')) return;
      started++;
      if (started === crash?.atStart) {
        crash.onCrash();
        await new Promise<never>(() => {});
      }
      if (started !== pauseAfter) return;
      const { parent_run_id: parent } = (await opened.getWorkflowRun(event.workflow_run_id)) ?? {};
      await opened.updateWorkflowRunMetadataIfRunning(parent ?? event.workflow_run_id, {
        operator_pause: request,
      });
      await writeFile(join(cwd, 'asked'), '');
    };
    const persist = opened.persistWorkflowEvent.bind(opened);
    opened.persistWorkflowEvent = async event => {
      await persist(event);
      await count(event);
    };
    return opened;
  }

  async function writeWorkflow(name: string, body: string): Promise<void> {
    await writeFile(
      join(cwd, '.archon', 'workflows', `${name}.yaml`),
      `name: ${name}\ndescription: ${name}\nmutates_checkout: false\n${body}`
    );
  }

  async function discover(name: string): Promise<ResolvedWorkflow> {
    const { workflows, errors } = await discoverWorkflows(cwd, { loadDefaults: false });
    const found = workflows.find(w => w.workflow.name === name);
    if (!found) throw new Error(`workflow ${name} not found: ${JSON.stringify(errors)}`);
    return found.workflow;
  }

  const launch = async () =>
    executeWorkflow(depsOf(store), makePlatform(), 'c', cwd, await discover('list'), 'goal', {
      conversationId: 'conv-db',
    });

  async function resume(
    runId: string,
    workflow: string,
    ...opened: Parameters<typeof openStore>
  ): Promise<void> {
    store = await openStore(...opened);
    const candidate = await store.getWorkflowRun(runId);
    if (!candidate) throw new Error('Missing run');
    const deps = depsOf(store);
    // A run left `running` by a crash is claimed as a resume by hand claims it.
    const cursor =
      candidate.status === 'running'
        ? ownerlessResumeCursor(candidate, testRunOwnerLease(runId))
        : undefined;
    const hydrated = await hydrateResumableRun(deps, candidate, cursor);
    await executeWorkflow(
      deps,
      makePlatform(),
      'c',
      cwd,
      await discover(workflow),
      candidate.user_message,
      { conversationId: 'conv-db' },
      { ...hydrated }
    );
  }

  /**
   * Run `pass` until its item start number `atStart`, where its process dies: what it was
   * running stays `running` in the store, under an owner that is gone.
   */
  async function crashAt(
    atStart: number,
    pass: (crash: { atStart: number; onCrash: () => void }) => Promise<void>
  ): Promise<void> {
    await new Promise<void>((onCrash, reject) => {
      pass({ atStart, onCrash }).catch(reject);
    });
    store = await openStore();
    const list = await unfinishedRun('list');
    for (const child of await store.findChildRuns(list.id))
      if (child.status === 'running')
        await store.updateWorkflowRun(child.id, { metadata: { execution_owner: goneOwner() } });
  }

  /** A file of this test as a bash body names it: unquoted, bash drops the `\` of Windows paths. */
  const shellPath = (name: string): string => `"${join(cwd, name).replaceAll('\\', '/')}"`;

  /** The items that ran, in start order: each item's script notes itself. */
  const ran = async (): Promise<string[]> =>
    (await readFile(join(cwd, 'ran'), 'utf8')).trim().split('\n');

  const unfinishedRun = async (workflow: string) => {
    const run = splitAttentionRead(await store.listUnfinishedRuns()).values.find(
      r => r.workflow_name === workflow
    );
    if (!run) throw new Error(`Missing unfinished run of ${workflow}`);
    return run;
  };

  /** The list's result: the aggregate the next node reads. */
  const aggregate = async (runId: string): Promise<unknown> => {
    const completed = (await store.listWorkflowEvents(runId)).find(
      e => e.step_name === 'work' && e.event_type === 'node_completed'
    );
    return completed && JSON.parse(String(completed.data.node_output));
  };

  /**
   * A list over `items` whose item `boom` fails, and every item while the file `failing` is
   * there, as sub-runs or inside the parent run. Parallel
   * items run until the pause is asked for: one that ended before would rightly free its slot.
   */
  async function writeList(
    kind: 'workflow' | 'include',
    items: string[],
    maxParallel: number,
    joinRule = 'all_done'
  ) {
    const value = kind === 'workflow' ? '"$ARGUMENTS"' : '$INPUTS.item';
    const untilAsked =
      maxParallel > 1
        ? `for _ in $(seq 200); do [ -f ${shellPath('asked')} ] && break; sleep 0.05; done`
        : ':';
    await writeWorkflow(
      'one',
      `${kind === 'include' ? 'inputs:\n  item:\n    type: string\n    required: true\n' : ''}nodes:
  - id: item
    bash: |
      item=${value}
      echo "$item" >> ${shellPath('ran')}
      ${untilAsked}
      if [ "$item" = boom ] || [ -f ${shellPath('failing')} ]; then exit 3; fi
      printf 'did:%s' "$item"
`
    );
    await writeWorkflow(
      'list',
      `nodes:
  - id: work
    ${kind}: one
    fan_out:
      items: '${JSON.stringify(items)}'
      ${kind === 'include' ? 'as: item\n      ' : ''}max_parallel: ${String(maxParallel)}
      join: ${joinRule}
`
    );
  }

  for (const kind of ['workflow', 'include'] as const) {
    it(`${kind}: one at a time, item two starts only after the resume`, async () => {
      await writeList(kind, ['a', 'b', 'c', 'd'], 1);
      store = await openStore(1);
      await launch();
      const paused = await unfinishedRun('list');
      expect(operatorPause(paused)?.state).toBe('paused');
      expect(await ran()).toEqual(['a']);

      await resume(paused.id, 'list');
      expect((await store.getWorkflowRun(paused.id))?.status).toBe('completed');
      expect(await ran()).toEqual(['a', 'b', 'c', 'd']);
      expect(await aggregate(paused.id)).toEqual(['did:a', 'did:b', 'did:c', 'did:d']);
    });

    it(`${kind}: in parallel, the running items finish and no other starts`, async () => {
      await writeList(kind, ['a', 'b', 'c', 'd'], 2);
      store = await openStore(2);
      await launch();
      const paused = await unfinishedRun('list');
      expect(operatorPause(paused)?.state).toBe('paused');
      expect((await ran()).sort()).toEqual(['a', 'b']);

      await resume(paused.id, 'list');
      expect((await ran()).sort()).toEqual(['a', 'b', 'c', 'd']);
      expect(await aggregate(paused.id)).toEqual(['did:a', 'did:b', 'did:c', 'did:d']);
    });

    it(`${kind}: an item that failed before the pause stays failed`, async () => {
      await writeList(kind, ['boom', 'b'], 1);
      store = await openStore(1);
      await launch();
      const paused = await unfinishedRun('list');
      expect(await ran()).toEqual(['boom']);

      await resume(paused.id, 'list');
      expect(await ran()).toEqual(['boom', 'b']);
      expect(await aggregate(paused.id)).toEqual([
        expect.objectContaining({ archon_failed: true, status: 'failed' }),
        'did:b',
      ]);
    });

    it(`${kind}: a resume after the pause continues the list, one after a crash recovers it`, async () => {
      await writeList(kind, ['boom', 'b', 'c', 'd'], 1);
      store = await openStore(1);
      await launch();
      const { id } = await unfinishedRun('list');
      expect(await ran()).toEqual(['boom']);

      // Continued: the failed item is kept and b runs. The process dies as c starts.
      await crashAt(2, crash => resume(id, 'list', undefined, crash));
      expect(await ran()).toEqual(['boom', 'b']);

      // Recovered: the failed item runs again, as after any crash, and the finished one does not.
      await resume(id, 'list');
      expect((await store.getWorkflowRun(id))?.status).toBe('completed');
      expect(await ran()).toEqual(['boom', 'b', 'boom', 'c', 'd']);
      expect(await aggregate(id)).toEqual([
        expect.objectContaining({ archon_failed: true, status: 'failed' }),
        'did:b',
        'did:c',
        'did:d',
      ]);
    });

    it(`${kind}: a pause while a crashed list is recovered loses no item still to run`, async () => {
      await writeList(kind, ['boom', 'b', 'c', 'd'], 1);
      await writeFile(join(cwd, 'failing'), '');
      await crashAt(3, async crash => {
        store = await openStore(undefined, crash);
        await launch();
      });
      const { id } = await unfinishedRun('list');
      expect(await ran()).toEqual(['boom', 'b']);
      await rm(join(cwd, 'failing'));

      await resume(id, 'list', 1);
      expect(operatorPause(await unfinishedRun('list'))?.state).toBe('paused');
      expect(await ran()).toEqual(['boom', 'b', 'boom']);

      // b failed and c was interrupted before the paused pass; only boom failed in it.
      await resume(id, 'list');
      expect(await ran()).toEqual(['boom', 'b', 'boom', 'b', 'c', 'd']);
      expect(await aggregate(id)).toEqual([
        expect.objectContaining({ archon_failed: true, status: 'failed' }),
        'did:b',
        'did:c',
        'did:d',
      ]);
    });

    it(`${kind}: a pause while a failed list is recovered loses no item still to run`, async () => {
      await writeList(kind, ['a', 'b', 'c'], 1, 'all_success');
      await writeFile(join(cwd, 'failing'), '');
      const { workflowRunId: id } = await launch();
      if (!id) throw new Error('Missing run');
      expect((await store.getWorkflowRun(id))?.status).toBe('failed');
      await rm(join(cwd, 'failing'));

      // Paused twice: what is left is recorded anew by each pause.
      await resume(id, 'list', 1);
      await resume(id, 'list', 1);
      expect(await ran()).toEqual(['a', 'b', 'c', 'a', 'b']);

      await resume(id, 'list');
      expect((await store.getWorkflowRun(id))?.status).toBe('completed');
      expect(await ran()).toEqual(['a', 'b', 'c', 'a', 'b', 'c']);
      expect(await aggregate(id)).toEqual(['did:a', 'did:b', 'did:c']);
    });

    it(`${kind}: a request during the last item lets the list and the run complete`, async () => {
      await writeList(kind, ['a', 'b'], 1);
      store = await openStore(2);
      await launch();
      expect(await store.listUnfinishedRuns()).toEqual([]);
      expect(await ran()).toEqual(['a', 'b']);
    });
  }

  it('include: an item that hit a usage limit before the pause names its provider for the wait after it', async () => {
    const resetAt = new Date(Date.now() + 10 * 60_000).toISOString();
    const asked: string[] = [];
    depsOf = opened => ({
      ...makeDeps(opened),
      getAgentProvider: () =>
        settlingProvider({
          ...makeProvider(),
          sendQuery: async function* (prompt: string) {
            const item = prompt.includes('limited') ? 'limited' : 'fine';
            asked.push(item);
            if (item === 'fine') yield { type: 'agent_message_chunk', text: 'done' };
            yield item === 'fine'
              ? { type: 'result', sessionId: 'sess' }
              : {
                  type: 'result',
                  isError: true,
                  failure: { class: 'quota_exhausted', evidence: 'session limit', resetAt },
                };
          },
        }) as unknown as ReturnType<WorkflowDeps['getAgentProvider']>,
    });
    await writeList('include', ['limited', 'fine'], 1, 'all_success');
    await writeWorkflow(
      'one',
      'inputs:\n  item:\n    type: string\n    required: true\nnodes:\n  - id: item\n    prompt: do $INPUTS.item\n'
    );
    store = await openStore(1);
    await launch();
    const paused = await unfinishedRun('list');
    expect(operatorPause(paused)?.state).toBe('paused');

    await resume(paused.id, 'list');
    // The limited item was kept, not run again, and the wait is for its limit.
    expect(asked).toEqual(['limited', 'fine']);
    const waiting = await store.getWorkflowRun(paused.id);
    if (!waiting) throw new Error('Missing run');
    expect(waiting.metadata.wait).toMatchObject({
      kind: 'quota',
      nodeId: 'work',
      resumeAt: resetAt,
    });
    expect((await readRunLimit(store, waiting))?.provider).toBe('claude');
  });

  it('answering a waiting child does not continue a run its operator paused with items left', async () => {
    await writeList('workflow', ['a', 'b'], 1);
    await writeWorkflow(
      'one',
      `nodes:
  - id: item
    bash: |
      echo "$ARGUMENTS" >> ${shellPath('ran')}
  - id: ask
    depends_on: [item]
    wait:
      attention: Go on?
`
    );
    store = await openStore(1);
    await launch();
    const paused = await unfinishedRun('list');
    expect(operatorPause(paused)?.state).toBe('paused');
    const child = await unfinishedRun('one');
    const wait = child.metadata.wait;
    if (!isWorkflowWaitContext(wait) || wait.kind !== 'attention' || !wait.pauseId)
      throw new Error('Missing attention wait');
    await store.answerAttentionWait(child.id, {
      pauseId: wait.pauseId,
      answer: { text: 'yes' },
      answeredVia: 'web',
      answeredAt: new Date().toISOString(),
    });

    await resume(child.id, 'one');
    expect((await store.getWorkflowRun(child.id))?.status).toBe('completed');
    expect((await store.getWorkflowRun(paused.id))?.status).toBe('paused');
    expect(await ran()).toEqual(['a']);

    await resume(paused.id, 'list');
    expect(await ran()).toEqual(['a', 'b']);
  });
});

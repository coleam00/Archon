// @archon-test-isolated
import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { createFileWorkflowStore } from '../../../file-store/store';
import { executeDagWorkflow } from '../../../dag-executor';
import { hydrateResumableRun } from '../../../run-resume';
import { FAILED_RUN_EVENT_TYPES, readFailedResume } from '../../../failed-run-resume';
import { readNodeRecordEvent } from '../../../node-record-reader';
import { dagNodeSchema, isWorkflowWaitContext } from '../../../schemas';
import {
  createMockDeps,
  createMockPlatform,
  dagOptions,
  deliveredMessages,
} from '../../test-utils';

type FileStore = Awaited<ReturnType<typeof createFileWorkflowStore>>;

// `count` numbers every body run in a counter file; `check` fails once, when the counter
// reads 2, if `failOnce` is set. Resume must continue in the round it stopped in.
function roundsGroup(group: Record<string, unknown>, failOnce: boolean): unknown {
  return withCheck(group, {
    bash: failOnce
      ? 'n=$(cat counter); if [ "$n" = 2 ] && [ ! -f failed ]; then touch failed; exit 1; fi; echo "checked-$n"'
      : 'echo "checked-$(cat counter)"',
  });
}

function withCheck(group: Record<string, unknown>, check: Record<string, unknown>): unknown {
  return {
    id: 'rounds',
    loop_group: {
      max_iterations: 3,
      until_bash: 'exit 1',
      ...group,
      nodes: [
        {
          id: 'count',
          bash: 'n=$(( $(cat counter 2>/dev/null || echo 0) + 1 )); echo $n > counter; echo "run=$n prev=[$LOOP_PREV.check.output]"',
        },
        {
          id: 'check',
          depends_on: ['count'],
          ...check,
        },
      ],
    },
  };
}

interface Scenario {
  group: Record<string, unknown>;
  failOnce: boolean;
  /** Replaces the group and adds nodes after it. */
  nodes?: unknown[];
  /** Wraps the first run's store, to stop it at a chosen record. */
  interrupt?: (store: FileStore) => void;
  /** Edits the first run's records before the resume reads them. */
  afterFirstRun?: (store: FileStore, storeRoot: string, runId: string) => Promise<void>;
}

async function stopThenResume(root: string, scenario: Scenario) {
  const storeRoot = join(root, 'store');
  const store = await createFileWorkflowStore({ root: storeRoot });
  const created = await store.createWorkflowRun({ workflow_name: 'rounds', user_message: '' });
  const run = await store.claimPendingWorkflowRun(created.id, root);
  if (!run) throw new Error('Claim failed');
  const workflow = {
    name: 'rounds',
    nodes: (scenario.nodes ?? [roundsGroup(scenario.group, scenario.failOnce)]).map(node =>
      dagNodeSchema.parse(node)
    ),
  };
  scenario.interrupt?.(store);
  await executeDagWorkflow(
    dagOptions({ deps: createMockDeps(store), cwd: root, workflowRun: run, workflow })
  ).catch(() => undefined);
  const counterAfterFirstRun = (await readFile(join(root, 'counter'), 'utf8')).trim();
  await scenario.afterFirstRun?.(store, storeRoot, run.id);
  const resumeStore = await createFileWorkflowStore({ root: storeRoot });
  const candidate = await resumeStore.getWorkflowRun(run.id);
  if (!candidate) throw new Error('Missing run');
  const resumed = await hydrateResumableRun({ store: resumeStore }, candidate);
  if (!resumed) throw new Error('Missing resume');
  const platform = createMockPlatform();
  await executeDagWorkflow({
    ...dagOptions({ deps: createMockDeps(resumeStore), cwd: root, workflowRun: run, workflow }),
    platform,
    ...resumed,
    workflowRun: resumed.preCreatedRun,
  });
  const events = await resumeStore.listWorkflowEvents(run.id);
  const groupRecords = events
    .filter(e => e.step_name === 'rounds' && e.event_type !== 'loop_iteration_started')
    .map(e => readNodeRecordEvent(e))
    .filter(r => r !== undefined);
  return {
    status: (await resumeStore.getWorkflowRun(run.id))?.status,
    counterAfterFirstRun,
    counter: (await readFile(join(root, 'counter'), 'utf8')).trim(),
    iterations: events
      .filter(e => e.step_name === 'rounds' && e.event_type === 'loop_iteration_started')
      .map(e => e.data.iteration),
    countOutputs: events
      .filter(e => e.step_name === 'rounds.count' && e.event_type === 'node_completed')
      .map(e => readNodeRecordEvent(e)?.data.node_output?.trim()),
    lastGroupRecord: groupRecords.at(-1),
    readerOutput: events
      .filter(e => e.step_name === 'reader' && e.event_type === 'node_completed')
      .map(e => readNodeRecordEvent(e)?.data.node_output?.trim()),
    messages: deliveredMessages(platform),
  };
}

async function inTempRoot<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'loop-failure-resume-'));
  try {
    return await fn(root);
  } finally {
    await removeTempTree(root);
  }
}

// Completes in the third round: the fourth body run, counting round two's re-run.
const completesInRoundThree = { until_bash: 'test "$(cat counter)" = 4' };

/** Drops the group's node_failed record, leaving it started, as a killed process would. */
async function dropGroupFailure(_: FileStore, storeRoot: string, runId: string): Promise<void> {
  const log = join(storeRoot, 'runs', runId, 'log.jsonl');
  const lines = (await readFile(log, 'utf8')).trim().split('\n');
  let dropped = 0;
  const kept = lines.map(line => {
    const entry = JSON.parse(line) as { events: { step_name?: string; event_type: string }[] };
    const events = entry.events.filter(
      e => !(e.step_name === 'rounds' && e.event_type === 'node_failed')
    );
    dropped += entry.events.length - events.length;
    return JSON.stringify({ ...entry, events });
  });
  expect(dropped).toBe(1);
  await writeFile(log, `${kept.join('\n')}\n`);
}

for (const [name, afterFirstRun] of [
  ['failed', undefined],
  ['killed', dropGroupFailure],
] as const) {
  test(`a group ${name} in round two resumes in round two and keeps its earlier rounds`, () =>
    inTempRoot(async root => {
      const result = await stopThenResume(root, {
        group: completesInRoundThree,
        failOnce: true,
        afterFirstRun,
      });
      expect(result.counterAfterFirstRun).toBe('2');
      expect(result.status).toBe('completed');
      // Round one never runs again; round two re-runs in full, then round three.
      expect(result.iterations).toEqual([1, 2, 2, 3]);
      expect(result.countOutputs).toEqual([
        "run=1 prev=['']",
        "run=2 prev=['checked-1']",
        "run=3 prev=['checked-1']",
        "run=4 prev=['checked-3']",
      ]);
      expect(result.messages).toContain("Loop-group node 'rounds' completed after 3 iterations");
      expect(result.lastGroupRecord?.metadata?.lifecycle.status).toBe('completed');
      expect(result.lastGroupRecord?.data.node_output).toBe('checked-4');
    }));
}

/**
 * Stops the first run at the first record `matches` selects: that record never reaches the
 * store, so the run is left running with no live owner, and an operator fails it to resume.
 */
function stopAtRecord(
  matches: (event: Parameters<FileStore['persistWorkflowEvent']>[0]) => boolean
): Pick<Scenario, 'interrupt' | 'afterFirstRun'> {
  return {
    interrupt: store => {
      const persist = store.persistWorkflowEvent.bind(store);
      let rejected = false;
      store.persistWorkflowEvent = async event => {
        if (!rejected && matches(event)) {
          rejected = true;
          throw new Error('store unavailable');
        }
        return persist(event);
      };
    },
    afterFirstRun: async (store, _root, runId) => {
      expect((await store.getWorkflowRun(runId))?.status).toBe('running');
      await store.failWorkflowRun(runId, 'owner gone');
    },
  };
}

test('a group stopped between rounds resumes in the next round without replaying the last', () =>
  inTempRoot(async root => {
    const result = await stopThenResume(root, {
      group: { until_bash: 'test "$(cat counter)" = 3' },
      failOnce: false,
      // Round one finished; round two's first body record never reaches the store.
      ...stopAtRecord(
        event =>
          event.step_name === 'rounds.count' &&
          event.event_type === 'node_started' &&
          event.data?.iteration === 2
      ),
    });
    expect(result.counterAfterFirstRun).toBe('1');
    expect(result.status).toBe('completed');
    expect(result.iterations).toEqual([1, 2, 2, 3]);
    expect(result.countOutputs).toEqual([
      "run=1 prev=['']",
      "run=2 prev=['checked-1']",
      "run=3 prev=['checked-2']",
    ]);
    expect(result.messages).toContain("Loop-group node 'rounds' completed after 3 iterations");
  }));

test('a group stopped after its last round finished completes on resume without re-running it', () =>
  inTempRoot(async root => {
    const result = await stopThenResume(root, {
      group: { until_bash: 'test "$(cat counter)" = 2' },
      failOnce: false,
      // Round two met the condition; the group's own completion never reaches the store.
      ...stopAtRecord(
        event => event.step_name === 'rounds' && event.event_type === 'node_completed'
      ),
    });
    expect(result.counterAfterFirstRun).toBe('2');
    expect(result.status).toBe('completed');
    expect(result.counter).toBe('2');
    expect(result.iterations).toEqual([1, 2]);
    expect(result.messages).toContain("Loop-group node 'rounds' completed after 2 iterations");
    expect(result.lastGroupRecord?.data.node_output).toBe('checked-2');
  }));

test('a group stopped after it ran out of rounds keeps its last structured output on resume', () =>
  inTempRoot(async root => {
    const result = await stopThenResume(root, {
      group: {},
      failOnce: false,
      nodes: [
        withCheck(
          { max_iterations: 2, on_exhausted: 'complete' },
          {
            bash: 'echo "{\\"outcome\\":\\"checked-$(cat counter)\\"}"',
            output_format: { type: 'object', properties: { outcome: { type: 'string' } } },
          }
        ),
        { id: 'reader', depends_on: ['rounds'], bash: 'echo "result=$rounds.output.outcome"' },
      ],
      // The group exhausted and completed; that completion never reaches the store.
      ...stopAtRecord(
        event => event.step_name === 'rounds' && event.event_type === 'node_completed'
      ),
    });
    expect(result.counterAfterFirstRun).toBe('2');
    expect(result.status).toBe('completed');
    expect(result.counter).toBe('2');
    expect(result.iterations).toEqual([1, 2]);
    expect(result.lastGroupRecord?.data.structured_output).toEqual({ outcome: 'checked-2' });
    expect(result.readerOutput).toEqual(["result='checked-2'"]);
  }));

/** What attention says of a resume of the run as its first pass left it. */
function refusalAfterFirstRun() {
  const read: { refusal?: Awaited<ReturnType<typeof readFailedResume>>['resumeRefusal'] } = {};
  const afterFirstRun: Scenario['afterFirstRun'] = async (store, _root, runId) => {
    const run = await store.getWorkflowRun(runId);
    if (!run) throw new Error('Missing run');
    const events = await store.listEventsForRuns([runId], FAILED_RUN_EVENT_TYPES);
    const resume = await readFailedResume(store, run, events.get(runId) ?? []);
    read.refusal = resume.resumeRefusal;
  };
  return { read, afterFirstRun };
}

test('a group that ran out of rounds fails again on resume without a new round, so attention offers none', () =>
  inTempRoot(async root => {
    const { read, afterFirstRun } = refusalAfterFirstRun();
    const result = await stopThenResume(root, { group: {}, failOnce: false, afterFirstRun });
    expect(read.refusal).toBe('max_iterations');
    expect(result.counterAfterFirstRun).toBe('3');
    expect(result.status).toBe('failed');
    expect(result.counter).toBe('3');
    expect(result.iterations).toEqual([1, 2, 3]);
    const lifecycle = result.lastGroupRecord?.metadata?.lifecycle;
    expect(lifecycle?.status === 'failed' ? lifecycle.failureKind : undefined).toBe(
      'max_iterations'
    );
  }));

test('a group inside another that ran out of rounds is refused too: the outer round stops at it again', () =>
  inTempRoot(async root => {
    const { read, afterFirstRun } = refusalAfterFirstRun();
    const inner = roundsGroup({}, false);
    const outer = { id: 'outer', loop_group: { max_iterations: 2, until_bash: 'exit 1' } };
    const result = await stopThenResume(root, {
      group: {},
      failOnce: false,
      nodes: [{ ...outer, loop_group: { ...outer.loop_group, nodes: [inner] } }],
      afterFirstRun,
    });
    expect(read.refusal).toBe('max_iterations');
    expect(result.status).toBe('failed');
    expect([result.counterAfterFirstRun, result.counter]).toEqual(['3', '3']);
  }));

/** A workflow file `name` in the project at `root`, for a list to include. */
async function writeBlock(root: string, name: string, nodes: unknown[]): Promise<void> {
  const directory = join(root, '.archon', 'workflows');
  await mkdir(directory, { recursive: true });
  const inputs = { part: { required: true } };
  const block = { name, description: name, mutates_checkout: false, inputs, nodes };
  await writeFile(join(directory, `${name}.yaml`), JSON.stringify(block));
}

const listOf = (block: string, join: 'all_success' | 'all_done') => ({
  id: `each-${block}`,
  include: block,
  fan_out: { items: '["a"]', as: 'part', join },
});

test.each([
  ['a list that needs every item', 'all_success', 'all_success', 'max_iterations'],
  ['an inner list that took the failure', 'all_success', 'all_done', null],
  ['an outer list that took the failure', 'all_done', 'all_success', null],
] as const)(
  'a group out of rounds in %s: attention offers the resume only when it can get past the group',
  (_name, outer, inner, refusal) =>
    inTempRoot(async root => {
      const { read, afterFirstRun } = refusalAfterFirstRun();
      const fixed = { id: 'fixed', bash: 'test -f fixed' };
      await writeBlock(root, 'rounds-block', [roundsGroup({}, false)]);
      await writeBlock(root, 'inner-list', [
        listOf('rounds-block', inner),
        { ...fixed, depends_on: ['each-rounds-block'] },
      ]);
      const result = await stopThenResume(root, {
        group: {},
        failOnce: false,
        nodes: [
          listOf('inner-list', outer),
          { ...fixed, id: 'last', depends_on: ['each-inner-list'] },
        ],
        afterFirstRun: async (...ran) => {
          await afterFirstRun(...ran);
          await writeFile(join(root, 'fixed'), '');
        },
      });
      expect(read.refusal).toBe(refusal);
      expect(result.status).toBe(refusal === null ? 'completed' : 'failed');
      // No resume gives the group another round.
      expect([result.counterAfterFirstRun, result.counter]).toEqual(['3', '3']);
    })
);

test('a group that failed mid-round runs out of rounds at max_iterations across the resume', () =>
  inTempRoot(async root => {
    const { read, afterFirstRun } = refusalAfterFirstRun();
    const result = await stopThenResume(root, { group: {}, failOnce: true, afterFirstRun });
    // Its resume has rounds left, so attention offers it.
    expect(read.refusal).toBeNull();
    expect(result.counterAfterFirstRun).toBe('2');
    expect(result.status).toBe('failed');
    // Rounds 2 and 3 only: round one's use still counts against max_iterations: 3.
    expect(result.counter).toBe('4');
    expect(result.iterations).toEqual([1, 2, 2, 3]);
    const lifecycle = result.lastGroupRecord?.metadata?.lifecycle;
    expect(lifecycle?.status === 'failed' ? lifecycle.failureKind : undefined).toBe(
      'max_iterations'
    );
  }));

test('a group stopped after its first body node resumes in that round', () =>
  inTempRoot(async root => {
    const result = await stopThenResume(root, {
      group: completesInRoundThree,
      failOnce: false,
      // Round two's count finished; its check never starts.
      ...stopAtRecord(
        event =>
          event.step_name === 'rounds.check' &&
          event.event_type === 'node_started' &&
          event.data?.iteration === 2
      ),
    });
    expect(result.counterAfterFirstRun).toBe('2');
    expect(result.status).toBe('completed');
    expect(result.iterations).toEqual([1, 2, 2, 3]);
    expect(result.countOutputs).toEqual([
      "run=1 prev=['']",
      "run=2 prev=['checked-1']",
      "run=3 prev=['checked-1']",
      "run=4 prev=['checked-3']",
    ]);
    expect(result.messages).toContain("Loop-group node 'rounds' completed after 3 iterations");
  }));

test('a repeated resume continues the group execution that failed, not an earlier one', () =>
  inTempRoot(async root => {
    const storeRoot = join(root, 'store');
    const store = await createFileWorkflowStore({ root: storeRoot });
    const created = await store.createWorkflowRun({ workflow_name: 'rounds', user_message: '' });
    const run = await store.claimPendingWorkflowRun(created.id, root);
    if (!run) throw new Error('Claim failed');
    const workflow = {
      name: 'rounds',
      nodes: [
        {
          ...(withCheck(
            { on_exhausted: 'complete' },
            {
              // The re-executed group fails once, in its first round.
              bash: 'n=$(cat counter); if [ "$n" = 4 ] && [ ! -f failed ]; then touch failed; exit 1; fi; echo "checked-$n"',
            }
          ) as Record<string, unknown>),
          always_run: true,
        },
        {
          id: 'after',
          depends_on: ['rounds'],
          bash: 'if [ ! -f after-failed ]; then touch after-failed; exit 1; fi; echo after',
        },
      ].map(node => dagNodeSchema.parse(node)),
    };
    const options = dagOptions({
      deps: createMockDeps(store),
      cwd: root,
      workflowRun: run,
      workflow,
    });
    await executeDagWorkflow(options);
    const counter = async () => (await readFile(join(root, 'counter'), 'utf8')).trim();
    expect(await counter()).toBe('3');
    for (const expected of ['4', '7']) {
      const candidate = await store.getWorkflowRun(run.id);
      if (!candidate) throw new Error('Missing run');
      expect(candidate.status).toBe('failed');
      const resumed = await hydrateResumableRun({ store }, candidate);
      if (!resumed) throw new Error('Missing resume');
      await executeDagWorkflow({ ...options, ...resumed, workflowRun: resumed.preCreatedRun });
      expect(await counter()).toBe(expected);
    }
    expect((await store.getWorkflowRun(run.id))?.status).toBe('completed');
    const iterations = (await store.listWorkflowEvents(run.id))
      .filter(e => e.step_name === 'rounds' && e.event_type === 'loop_iteration_started')
      .map(e => e.data.iteration);
    // First execution 1-3; the always_run re-execution fails in 1, then resumes in 1.
    expect(iterations).toEqual([1, 2, 3, 1, 1, 2, 3]);
  }));

test('a body node killed mid-round gets its scratch back on the re-run, which releases it', () =>
  inTempRoot(async root => {
    let killedScratch = '';
    const result = await stopThenResume(root, {
      group: completesInRoundThree,
      failOnce: false,
      nodes: [
        withCheck(completesInRoundThree, {
          bash: 'echo "$NODE_SCRATCH_DIR" >> scratch-dirs; n=$(cat counter); if [ "$n" = 2 ] && [ ! -f failed ]; then touch failed; exit 1; fi; echo "checked-$n"',
        }),
      ],
      afterFirstRun: async (_store, storeRoot, runId) => {
        // A kill writes no failure and releases nothing: drop the failures the first run
        // recorded and put back the scratch its in-process release removed.
        const log = join(storeRoot, 'runs', runId, 'log.jsonl');
        const lines = (await readFile(log, 'utf8')).trim().split('\n');
        const kept = lines.map(line => {
          const entry = JSON.parse(line) as {
            events: { step_name?: string; event_type: string }[];
          };
          const events = entry.events.filter(
            e =>
              e.event_type !== 'node_failed' ||
              (e.step_name !== 'rounds' && e.step_name !== 'rounds.check')
          );
          return JSON.stringify({ ...entry, events });
        });
        await writeFile(log, `${kept.join('\n')}\n`);
        killedScratch = (await readFile(join(root, 'scratch-dirs'), 'utf8')).trim().split('\n')[1];
        await mkdir(killedScratch, { recursive: true });
        await writeFile(join(killedScratch, 'left-by-kill'), 'x');
      },
    });
    expect(result.status).toBe('completed');
    expect(result.iterations).toEqual([1, 2, 2, 3]);
    const dirs = (await readFile(join(root, 'scratch-dirs'), 'utf8')).trim().split('\n');
    // Round two's re-run reuses the killed invocation, so its scratch is released when the
    // re-run ends rather than held to the end of the group.
    expect(dirs).toHaveLength(4);
    expect(dirs[2]).toBe(killedScratch);
    expect(existsSync(killedScratch)).toBe(false);
  }));

/**
 * Runs a max_iterations: 1 group to its terminal attention wait in round one and answers it,
 * which authorizes round two. The wait is skipped in round two, so a round two that runs
 * to the end meets the exhausted limit instead of pausing.
 */
async function answeredPastLimit(
  root: string,
  group: Record<string, unknown>,
  failOnce: boolean,
  close: 'answer' | 'expire' = 'answer'
) {
  const store = await createFileWorkflowStore({ root: join(root, 'store') });
  const created = await store.createWorkflowRun({ workflow_name: 'rounds', user_message: '' });
  const run = await store.claimPendingWorkflowRun(created.id, root);
  if (!run) throw new Error('Claim failed');
  const rounds = roundsGroup({ max_iterations: 1, ...group }, failOnce) as {
    loop_group: { nodes: unknown[] };
  };
  rounds.loop_group.nodes.push({
    id: 'pause',
    depends_on: ['check'],
    when: "$check.output != 'checked-2'",
    wait:
      close === 'answer'
        ? { attention: 'Continue?' }
        : { attention: 'Continue?', form: 'approval', deadline_ms: 1 },
  });
  const platform = createMockPlatform();
  const options = {
    ...dagOptions({
      deps: createMockDeps(store),
      cwd: root,
      workflowRun: run,
      workflow: { name: 'rounds', nodes: [dagNodeSchema.parse(rounds)] },
    }),
    platform,
  };
  const resume = async () => {
    const candidate = await store.getWorkflowRun(run.id);
    if (!candidate) throw new Error('Missing run');
    const resumed = await hydrateResumableRun({ store }, candidate);
    if (!resumed) throw new Error('Missing resume');
    await executeDagWorkflow({ ...options, ...resumed, workflowRun: resumed.preCreatedRun });
  };

  await executeDagWorkflow(options);
  const paused = await store.getWorkflowRun(run.id);
  expect(paused?.status).toBe('paused');
  const wait = paused?.metadata.wait;
  if (!isWorkflowWaitContext(wait) || wait.kind !== 'attention' || !wait.pauseId)
    throw new Error('Missing attention wait');
  if (close === 'expire')
    expect(
      await store.expireAttentionWait(run.id, wait.pauseId, new Date(Date.now() + 1000))
    ).toEqual({ expired: true });
  else
    await store.answerAttentionWait(run.id, {
      pauseId: wait.pauseId,
      answer: { text: 'continue' },
      answeredVia: 'web',
      answeredAt: new Date().toISOString(),
    });
  return {
    store,
    run,
    platform,
    resume,
    counter: async () => (await readFile(join(root, 'counter'), 'utf8')).trim(),
    iterations: async () =>
      (await store.listWorkflowEvents(run.id))
        .filter(e => e.step_name === 'rounds' && e.event_type === 'loop_iteration_started')
        .map(e => e.data.iteration),
  };
}

test('a round an attention answer authorized past max_iterations re-runs when it fails and resumes', () =>
  inTempRoot(async root => {
    const t = await answeredPastLimit(root, { on_exhausted: 'complete' }, true);
    // The answer authorizes round two, whose check fails.
    await t.resume();
    expect(await t.counter()).toBe('2');
    expect((await t.store.getWorkflowRun(t.run.id))?.status).toBe('failed');

    // Resuming the failure re-runs round two, which stays authorized, rather than exhausting
    // the group at max_iterations with round one's output.
    await t.resume();
    expect(await t.counter()).toBe('3');
    expect(await t.iterations()).toEqual([1, 2, 2]);
    expect((await t.store.getWorkflowRun(t.run.id))?.status).toBe('paused');
  }));

test('an expiry authorizes no round past max_iterations', () =>
  inTempRoot(async root => {
    const t = await answeredPastLimit(root, { on_exhausted: 'complete' }, false, 'expire');
    await t.resume();
    expect(await t.iterations()).toEqual([1]);
    expect((await t.store.getWorkflowRun(t.run.id))?.status).toBe('completed');
  }));

test('a finished answered round does not authorize another, and the limit reported is its round', () =>
  inTempRoot(async root => {
    const t = await answeredPastLimit(root, {}, false);
    // Round two runs to the end and exhausts the group; that failure never reaches the store.
    const persist = t.store.persistWorkflowEvent.bind(t.store);
    t.store.persistWorkflowEvent = async event => {
      if (event.step_name === 'rounds' && event.event_type === 'node_failed') {
        throw new Error('store unavailable');
      }
      return persist(event);
    };
    await t.resume().catch(() => undefined);
    expect(await t.counter()).toBe('2');
    expect((await t.store.getWorkflowRun(t.run.id))?.status).toBe('running');
    t.store.persistWorkflowEvent = persist;
    await t.store.failWorkflowRun(t.run.id, 'owner gone');
    const before = deliveredMessages(t.platform).length;

    await t.resume();
    // No round three: the finished round two needs a fresh answer.
    expect(await t.counter()).toBe('2');
    expect(await t.iterations()).toEqual([1, 2]);
    const resumeMessages = deliveredMessages(t.platform).slice(before).join('\n');
    expect(resumeMessages).toContain("Loop-group node 'rounds' exceeded max iterations (2) ");
  }));

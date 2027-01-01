/**
 * `workflow get`, `workflow status` and `workflow wait` say of a run what `workflow attention`
 * says of it. Each case seeds a run in a scratch store and runs the commands.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test';
import { hostname } from 'node:os';
import { attentionQueueSource } from '@archon/core/operations/attention-queue';
import { trackTempRoots } from '@archon/paths/test-utils';
import { readAttentionQueueItem } from '@archon/workflows/attention-queue';
import { EXECUTION_OWNER_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import { TOOL_CALL_ATTENTION_METADATA_KEY } from '@archon/workflows/schemas/workflow-run';
import type { RunDocument } from '@archon/workflows/run-document';
import { firstJsonPayload, spyOnJsonStdout } from '../test-support/workflow-harness-output';
import { createScratchWorkflowHost } from '../test-support/workflow-store';
import { attentionItemLines } from './workflow-attention-text';
import { getRun } from '../test-support/get-run';
import { workflowStatusCommand, workflowWaitCommand } from './workflow-query';

type Host = Awaited<ReturnType<typeof createScratchWorkflowHost>>;
type Metadata = Record<string, unknown>;

const trackStoreRoot = trackTempRoots();
const uid = process.getuid?.();
/** A process on this machine that is gone, and one on a machine nobody here can check. */
const GONE = { host: hostname(), pid: 424242, ...(uid === undefined ? {} : { uid }) };
const ELSEWHERE = { host: 'other-host', pid: 7 };
const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();

let printed: ReturnType<typeof spyOn>;
let stderr: ReturnType<typeof spyOn>;
beforeEach(() => {
  printed = spyOn(console, 'log').mockImplementation(() => {});
  stderr = spyOn(process.stderr, 'write').mockImplementation(((...args: unknown[]) => {
    const done = args.at(-1);
    if (typeof done === 'function') done();
    return true;
  }) as typeof process.stderr.write);
});
afterEach(() => {
  setSystemTime();
  printed.mockRestore();
  stderr.mockRestore();
});

/** Seed a claimed run that `owner` executes, in `status` with `metadata`. */
async function seed(
  host: Host,
  owner: object,
  status: 'running' | 'paused',
  metadata: Metadata = {},
  parentId?: string
): Promise<string> {
  const { store } = host.deps;
  const path = `/tmp/needs-${crypto.randomUUID()}`;
  const run = await store.createWorkflowRun({
    workflow_name: 'needs-wf',
    user_message: '',
    working_path: path,
    ...(parentId === undefined ? {} : { parent_run_id: parentId }),
  });
  await store.claimPendingWorkflowRun(run.id, path);
  await store.updateWorkflowRun(run.id, {
    ...(status === 'running' ? {} : { status }),
    metadata: { [EXECUTION_OWNER_METADATA_KEY]: owner, ...metadata },
  });
  return run.id;
}

const waitAt = (fields: Metadata): Metadata => ({
  wait: { owner: 'node', nodeId: 'build', pauseId: 'pause-1', waitingSince: ago(90), ...fields },
});
const limitWait = (): Metadata => waitAt({ kind: 'quota', resumeAt: ago(60) });
const timeWait = (): Metadata => waitAt({ kind: 'time', resumeAt: ago(60) });
/** The metadata of a run a host gave up on at the wait `metadata` records. */
const givenUp = (metadata: Metadata): Metadata => {
  const { nodeId, resumeAt, pauseId } = metadata.wait as Record<string, string>;
  return {
    ...metadata,
    continuation_given_up: {
      reason: 'checkout_gone',
      at: ago(50),
      attempts: 1,
      path: '/tmp/removed',
      cursor: { kind: 'wait', nodeId, resumeAt, pauseId },
    },
  };
};
const stalled = (): Metadata => ({
  [TOOL_CALL_ATTENTION_METADATA_KEY]: [
    {
      streamId: 'stream-1',
      nodeId: 'build',
      provider: 'claude',
      toolCallId: 'call-1',
      name: 'bash',
      startedAt: ago(45),
      lastProgressAt: ago(45),
      raisedAt: ago(40),
      thresholdMs: 30 * 60_000,
    },
  ],
});

/** A parent paused on a sub-run another machine executes, last seen `seenMinutesAgo`. */
async function seedParent(
  host: Host,
  seenMinutesAgo: number
): Promise<{ parentId: string; childId: string }> {
  setSystemTime(new Date(ago(120)));
  const parentId = await seed(host, ELSEWHERE, 'running');
  const childId = await seed(host, ELSEWHERE, 'running', {}, parentId);
  setSystemTime(new Date(Date.now() + (120 - seenMinutesAgo) * 60_000));
  await host.deps.store.recordOwnerSeen(childId);
  setSystemTime();
  await host.deps.store.updateWorkflowRun(parentId, {
    status: 'paused',
    metadata: waitAt({ kind: 'children', childRunIds: [childId] }),
  });
  return { parentId, childId };
}

async function requestStop(host: Host, runId: string): Promise<string> {
  await host.deps.store.requestRunStop(runId, { at: ago(1), by: null });
  return runId;
}

async function output(command: () => Promise<unknown>): Promise<string> {
  printed.mockClear();
  await command();
  return printed.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
}
const getText = (host: Host, runId: string) => output(() => getRun(host, runId));
/** The entry `workflow status` prints for the run. */
async function statusText(host: Host, runId: string): Promise<string> {
  const all = await output(() => workflowStatusCommand(host, '/tmp', { all: true }));
  const entry = all.split('  ID:     ').find(text => text.startsWith(runId));
  if (entry === undefined) throw new Error(`workflow status lists no run ${runId}`);
  return entry;
}
/** The JSON document `command` prints. */
async function json<T>(command: () => Promise<unknown>): Promise<T> {
  const stdout = spyOnJsonStdout();
  try {
    await command();
    return JSON.parse(firstJsonPayload(stdout)) as T;
  } finally {
    stdout.mockRestore();
  }
}
const waitText = (host: Host, runId: string) =>
  output(() => workflowWaitCommand(host, runId, undefined, undefined, 20));

/** The commands in `text` that act on a run or answer it. */
const commandsIn = (text: string): string[] => [
  ...new Set(
    text.match(
      /archon workflow (?:(?:resume|abandon|restart|end-turn) --run [\w-]+|answer --ref \S+ --choose [\w-]+)/g
    ) ?? []
  ),
];

/** Each state: how it is seeded, and what every view of the run leads with. */
const STATES: [string, (host: Host) => Promise<string>, string | undefined][] = [
  [
    'paused on a question',
    host =>
      seed(
        host,
        GONE,
        'paused',
        waitAt({ kind: 'attention', form: 'approval', message: 'Ship it?' })
      ),
    'Ship it?',
  ],
  [
    'paused on a usage limit',
    host => seed(host, GONE, 'paused', limitWait()),
    'tries again by itself',
  ],
  [
    'paused on a usage limit a host gave up on',
    host => seed(host, GONE, 'paused', givenUp(limitWait())),
    'so no host resumes it',
  ],
  [
    'paused on a time a host gave up on',
    host => seed(host, GONE, 'paused', givenUp(timeWait())),
    'so no host resumes it',
  ],
  ['paused on a sub-run', async host => (await seedParent(host, 1)).parentId, undefined],
  [
    'running with a stalled tool call',
    host => seed(host, ELSEWHERE, 'running', stalled()),
    'build: no progress on its open calls',
  ],
  [
    'asked to stop',
    async host => requestStop(host, await seed(host, ELSEWHERE, 'running')),
    'its executor records it cancelled, nobody has to act',
  ],
  ['running without its owner', host => seed(host, GONE, 'running'), 'its owner is gone'],
  [
    'asked to stop without its owner',
    async host => requestStop(host, await seed(host, GONE, 'running')),
    'no live owner carries it out',
  ],
  [
    'a sub-run gone quiet on another machine',
    async host => (await seedParent(host, 60)).childId,
    'its process ran on host other-host (pid 7)',
  ],
  [
    'paused with nothing recorded',
    host => seed(host, GONE, 'paused'),
    'paused with no durable wait recorded',
  ],
];

describe('the views of one run agree with attention', () => {
  it.each(STATES)('%s', async (_name, seedState, lead) => {
    const host = await createScratchWorkflowHost(trackStoreRoot);
    const runId = await seedState(host);
    const source = attentionQueueSource(host.deps.store, host.records.isolation);
    const item = await readAttentionQueueItem(source, runId);
    const attention = item == null ? '' : attentionItemLines(item, 'full').join('\n');
    if (lead === undefined) expect(attention).toBe('');
    else expect(attention).toContain(lead);

    const views = { get: await getText(host, runId), status: await statusText(host, runId) };
    // A view of a question also names the abandon it leaves open.
    const extra = item?.kind === 'ask' ? [`archon workflow abandon --run ${runId}`] : [];
    for (const text of Object.values(views)) {
      expect(commandsIn(text).sort()).toEqual([...commandsIn(attention), ...extra].sort());
      expect(text.includes('tries again by itself')).toBe(
        attention.includes('tries again by itself')
      );
      // A lost owner is worded around what the view already says of the run.
      if (lead !== undefined && item?.kind !== 'owner_lost') expect(text).toContain(lead);
    }
    // As JSON, both give attention's own items, and the same waits.
    const get = await json<RunDocument>(() => getRun(host, runId, { json: true }));
    const { runs } = await json<{ runs: RunDocument[] }>(() =>
      workflowStatusCommand(host, '/tmp', { all: true, json: true })
    );
    const listed = runs.find(run => run.id === runId);
    expect(listed?.attentionItems).toEqual(item == null ? [] : [item]);
    expect(listed).toMatchObject({ attentionItems: get.attentionItems, waits: get.waits });
    if (item?.kind === 'owner_lost') {
      expect(views.get).toContain('Running, but its owner is gone.');
      expect(views.status).toContain('Owner:  unreachable — ');
    }
  });

  it('names the sub-run a healthy parent waits for', async () => {
    const host = await createScratchWorkflowHost(trackStoreRoot);
    const { parentId, childId } = await seedParent(host, 1);
    expect(await getText(host, parentId)).toContain(`${childId}  needs-wf  running`);
    expect(await statusText(host, parentId)).toContain(`Waiting on sub-run ${childId}`);
  });
});

describe('a wait ends with what attention says', () => {
  it.each([
    ['a usage limit', limitWait],
    ['a time', timeWait],
  ])(
    'of a run a host gave up on at %s: nothing resumes it, end it and start it again',
    async (_at, pause) => {
      const host = await createScratchWorkflowHost(trackStoreRoot);
      const runId = await seed(host, GONE, 'paused', givenUp(pause()));
      const text = await waitText(host, runId);
      expect(text).toStartWith(`Run ${runId}:\n  Needs a look: the worktree it runs in`);
      expect(commandsIn(text)).toEqual([
        `archon workflow abandon --run ${runId}`,
        `archon workflow restart --run ${runId}`,
      ]);
      expect(text).not.toContain('tries again by itself');
    }
  );

  it('of a usage limit nobody gave up on: it tries again by itself, and when', async () => {
    const host = await createScratchWorkflowHost(trackStoreRoot);
    const limited = limitWait();
    const { resumeAt } = limited.wait as Record<string, string>;
    const runId = await seed(host, GONE, 'paused', limited);
    expect(await waitText(host, runId)).toContain(`tries again by itself at ${resumeAt}`);
  });

  it('of a run asked to stop whose owner is gone: only abandon', async () => {
    const host = await createScratchWorkflowHost(trackStoreRoot);
    const runId = await requestStop(host, await seed(host, GONE, 'running'));
    expect(commandsIn(await waitText(host, runId))).toEqual([
      `archon workflow abandon --run ${runId}`,
    ]);
  });
});

describe('a read that fails', () => {
  it('does not stop get from showing the run before it fails', async () => {
    const host = await createScratchWorkflowHost(trackStoreRoot);
    const { parentId } = await seedParent(host, 1);
    const spy = spyOn(host.deps.store, 'findChildRuns').mockRejectedValue(new Error('unreadable'));
    try {
      let failure: unknown;
      const text = await output(async () => {
        failure = await getRun(host, parentId).catch((error: unknown) => error);
      });
      expect(failure).toEqual(new Error('unreadable'));
      expect(text).toContain('Status: paused');
      expect(text).toContain('Sub-run facts unavailable — see logs');
      expect(text).toContain('Terminal record:');
    } finally {
      spy.mockRestore();
    }
  });

  it('get still describes a running run whose record of stalled calls does not read', async () => {
    const host = await createScratchWorkflowHost(trackStoreRoot);
    const runId = await seed(host, ELSEWHERE, 'running', {
      [TOOL_CALL_ATTENTION_METADATA_KEY]: 'damaged',
    });
    const text = await getText(host, runId);
    expect(text).toContain('running with unreadable tool-call attention');
    expect(commandsIn(text)).toEqual([`archon workflow abandon --run ${runId}`]);
  });
});

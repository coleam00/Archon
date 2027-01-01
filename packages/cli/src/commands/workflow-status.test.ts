/**
 * `workflow status --json` beside the commands whose shape it has: `workflow runs --json` for the
 * list and each run, `workflow get --json` for what it adds to a run. Each case runs them over one
 * scratch store.
 */
import { afterEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test';
import { hostname } from 'node:os';
import type { RunList } from '@archon/core/workflows/run-list-read';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { RunDocument } from '@archon/workflows/run-document';
import { EXECUTION_OWNER_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import { getRun } from '../test-support/get-run';
import { spyOnJsonStdout } from '../test-support/workflow-harness-output';
import { createScratchWorkflowHost } from '../test-support/workflow-store';
import { operatorOperationCommand } from './operator-operations';
import { workflowStatusCommand } from './workflow-query';

type Host = Awaited<ReturnType<typeof createScratchWorkflowHost>>;
type StatusRun = RunList['runs'][number] &
  Pick<RunDocument, 'waits' | 'attentionItems'> & {
    notice: unknown;
    nodes?: RunDocument['nodes'] | null;
    unread: string[];
  };
type Status = Omit<RunList, 'runs'> & {
  ok: true;
  runs: StatusRun[];
  ownerFilter: string | null;
  holds: unknown;
  heldStarts: unknown[];
};

const trackStoreRoot = trackTempRoots();
const uid = process.getuid?.();
/** A process on this machine that is gone, and one on a machine nobody here can check. */
const GONE = { host: hostname(), pid: 424242, ...(uid === undefined ? {} : { uid }) };
const ELSEWHERE = { host: 'other-host', pid: 7 };
const waitAt = (fields: object) => ({
  wait: {
    owner: 'node',
    nodeId: 'build',
    pauseId: 'pause-1',
    waitingSince: '2026-12-01T10:00:00.000Z',
    ...fields,
  },
});

afterEach(() => {
  setSystemTime();
});

/** A claimed run that `owner` executes; with `metadata.wait` it is paused there. */
async function seed(
  { deps: { store } }: Host,
  owner: object,
  metadata: Record<string, unknown> = {}
): Promise<string> {
  const path = `/tmp/status-${crypto.randomUUID()}`;
  const run = await store.createWorkflowRun({
    workflow_name: 'status-wf',
    user_message: 'Do it',
    working_path: path,
  });
  await store.claimPendingWorkflowRun(run.id, path);
  await store.updateWorkflowRun(run.id, {
    ...(metadata.wait === undefined ? {} : { status: 'paused' as const }),
    metadata: { [EXECUTION_OWNER_METADATA_KEY]: owner, ...metadata },
  });
  return run.id;
}

async function json<T>(command: () => Promise<unknown>): Promise<T> {
  const stdout = spyOnJsonStdout();
  try {
    await command();
    // The document is the last write: in this process log lines share the stream.
    return JSON.parse(String(stdout.mock.calls.at(-1)?.[0])) as T;
  } finally {
    stdout.mockRestore();
  }
}
const status = (host: Host, opts: { lost?: boolean; verbose?: boolean } = {}): Promise<Status> =>
  json(() => workflowStatusCommand(host, '/tmp', { all: true, json: true, ...opts }));
/** `workflow runs --status running --status paused --json`. */
const activeRuns = (host: Host, input: object): Promise<RunList> =>
  json(() =>
    operatorOperationCommand(
      host,
      'runList',
      { all: true, status: ['running', 'paused'], ...input },
      true,
      process.env
    )
  );

describe('workflow status --json', () => {
  it('prints the document of workflow runs, with what it adds beside it', async () => {
    const host = await createScratchWorkflowHost(trackStoreRoot);
    await seed(host, GONE);
    await seed(host, ELSEWHERE);
    await seed(host, GONE, waitAt({ kind: 'event', event: 'x', resumeAt: '2030-01-01T00:00:00Z' }));
    const { ownerFilter, holds, heldStarts, runs, ...list } = await status(host);
    expect({ ownerFilter, holds, heldStarts }).toEqual({
      ownerFilter: null,
      holds: { holds: [], allows: [] },
      heldStarts: [],
    });
    const summaries = runs.map(({ notice, attentionItems, waits, unread, ...summary }) => {
      expect(unread).toEqual([]);
      return summary;
    });
    expect({ ...list, runs: summaries } as unknown).toEqual(await activeRuns(host, { limit: 50 }));
  });

  it('lists 50 runs, and workflow runs goes on at next without repeating or skipping one', async () => {
    const host = await createScratchWorkflowHost(trackStoreRoot);
    // All in one second, so only the id orders them.
    setSystemTime(new Date('2026-12-01T10:00:00.000Z'));
    const ids: string[] = [];
    for (let index = 0; index < 60; index++) ids.push(await seed(host, ELSEWHERE));
    const page = await status(host);
    expect(page.runs).toHaveLength(50);
    expect(page.total).toBe(60);
    if (page.next === null) throw new Error('Expected a following page');
    const rest = await activeRuns(host, { after: page.next });
    expect(rest.next).toBeNull();
    expect([...page.runs, ...rest.runs].map(run => run.id).sort()).toEqual(ids.sort());
  });

  it('--lost finds a lost run behind a full page, counts the lost ones, and leaves out an unknown owner', async () => {
    const host = await createScratchWorkflowHost(trackStoreRoot);
    setSystemTime(new Date('2026-12-01T10:00:00.000Z'));
    const lost = await seed(host, GONE);
    setSystemTime(new Date('2026-12-01T11:00:00.000Z'));
    for (let index = 0; index < 50; index++) await seed(host, ELSEWHERE);
    expect((await status(host)).runs.map(run => run.id)).not.toContain(lost);
    expect(await status(host, { lost: true })).toMatchObject({
      runs: [{ id: lost, owner: 'unreachable', attentionItems: [{ kind: 'owner_lost' }] }],
      total: 1,
      next: null,
      counts: { running: 51 },
      ownerFilter: 'unreachable',
    });
  });

  it('--verbose gives the nodes workflow get --verbose gives', async () => {
    const host = await createScratchWorkflowHost(trackStoreRoot);
    const id = await seed(host, ELSEWHERE);
    for (const [event_type, data] of [
      ['node_started', {}],
      ['node_completed', { node_output: 'planned' }],
    ] as const)
      await host.deps.store.persistWorkflowEvent({
        workflow_run_id: id,
        event_type,
        step_name: 'plan',
        data,
      });
    const get = await json<RunDocument>(() => getRun(host, id, { json: true, verbose: true }));
    const [run] = (await status(host, { verbose: true })).runs;
    expect(run?.nodes).toMatchObject([{ nodeId: 'plan', output: 'planned' }]);
    expect(run?.nodes).toEqual(get.nodes);
    expect((await status(host)).runs[0]).not.toHaveProperty('nodes');
  });

  it('names what it could not read of a run, and lists the others whole', async () => {
    const host = await createScratchWorkflowHost(trackStoreRoot);
    const { store } = host.deps;
    const broken = await seed(host, ELSEWHERE);
    const whole = await seed(host, ELSEWHERE);
    const events = store.listWorkflowEvents;
    const unreadEvents = spyOn(store, 'listWorkflowEvents').mockImplementation((id, options) =>
      id === broken ? Promise.reject(new Error('events unavailable')) : events(id, options)
    );
    try {
      const { runs } = await status(host, { verbose: true });
      const read = (id: string) => runs.find(run => run.id === id);
      expect(read(broken)).toMatchObject({ nodes: null, attentionItems: [], unread: ['nodes'] });
      expect(read(whole)).toMatchObject({ nodes: [], attentionItems: [], unread: [] });
    } finally {
      unreadEvents.mockRestore();
    }
    // Attention's read fails for the first run it is asked for.
    const unreadClaims = spyOn(store, 'listAttentionClaims').mockRejectedValueOnce(
      new Error('claims unavailable')
    );
    try {
      const { runs } = await status(host);
      expect(runs.map(({ attentionItems, unread }) => ({ attentionItems, unread }))).toEqual([
        { attentionItems: null, unread: ['attentionItems'] },
        { attentionItems: [], unread: [] },
      ]);
    } finally {
      unreadClaims.mockRestore();
    }
  });

  it('walks the sub-runs of no run for what it needs: only the owner check reads them', async () => {
    const host = await createScratchWorkflowHost(trackStoreRoot);
    const child = await seed(host, ELSEWHERE);
    await seed(host, ELSEWHERE, waitAt({ kind: 'children', childRunIds: [child] }));
    const spy = spyOn(host.deps.store, 'findChildRuns');
    try {
      await activeRuns(host, {});
      const ownerChecks = spy.mock.calls.length;
      spy.mockClear();
      expect((await status(host)).runs.map(run => run.attentionItems)).toEqual([[], []]);
      expect(spy).toHaveBeenCalledTimes(ownerChecks);
    } finally {
      spy.mockRestore();
    }
  });
});

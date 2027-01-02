/**
 * `workflow status --json` beside the commands whose shape it has: `workflow runs --json` for the
 * list and each run, `workflow get --json` for what it adds to a run. Each case runs them over one
 * scratch store; what hangs on a flag runs the whole command line.
 */
import { afterEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtemp } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { RUN_LIST_LIMIT } from '@archon/core/operations/operator-declarations/run-list';
import type { RunList } from '@archon/core/workflows/run-list-read';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { RunDocument } from '@archon/workflows/run-document';
import { EXECUTION_OWNER_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import { captureCli } from '../test-support/command';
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
  metadata: Record<string, unknown> = {},
  projectId?: string
): Promise<string> {
  const path = `/tmp/status-${crypto.randomUUID()}`;
  const run = await store.createWorkflowRun({
    workflow_name: 'status-wf',
    user_message: 'Do it',
    working_path: path,
    codebase_id: projectId,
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
const status = (host: Host, opts: { verbose?: boolean } = {}): Promise<Status> =>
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
    const project = await host.records.codebases.createCodebase({
      name: 'acme/web',
      default_cwd: '/tmp/acme-web',
    });
    const inProject = await seed(host, GONE, {}, project.id);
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
    expect(summaries.find(run => run.id === inProject)?.project).toMatchObject({
      id: project.id,
      name: 'acme/web',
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
    // Attention's read fails for the first run that asks, since only a question's claim is read.
    const asking = waitAt({
      kind: 'attention',
      form: 'select',
      options: [{ id: 'apply' }, { id: 'discard' }],
      message: 'Apply?',
    });
    for (let seeded = 0; seeded < 2; seeded += 1) await seed(host, ELSEWHERE, asking);
    const unreadClaims = spyOn(store, 'listAttentionClaims').mockRejectedValueOnce(
      new Error('claims unavailable')
    );
    try {
      const { runs } = await status(host);
      const asked = runs.filter(({ status: runStatus }) => runStatus === 'paused');
      expect(asked.map(({ attentionItems, unread }) => ({ attentionItems, unread }))).toEqual([
        { attentionItems: null, unread: ['attentionItems'] },
        { attentionItems: [expect.objectContaining({ kind: 'ask' })], unread: [] },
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

/** As typed, flags and all, over a scratch SQLite install. */
describe('archon workflow status', () => {
  const trackHome = trackTempRoots();
  interface Row {
    id: string;
    owner: object;
    startedAt: string;
  }

  /** An install with `rows` as running runs, and the command line that reads it. */
  async function install(rows: readonly Row[]) {
    const home = trackHome(await mkdtemp(join(tmpdir(), 'archon-status-')));
    const cli = async <T>(...argv: string[]): Promise<T> => {
      const { status, stdout, stderr } = await captureCli([...argv, '--json', '--cwd', home], {
        ARCHON_HOME: home,
      });
      expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
      return JSON.parse(stdout) as T;
    };
    // The first command creates the store.
    await cli('workflow', 'status');
    const db = new Database(join(home, 'archon.db'));
    db.run(
      "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ('c', 'cli', 'c')"
    );
    const insert = db.query(
      `INSERT INTO remote_agent_workflow_runs
         (id, conversation_id, workflow_name, user_message, status, started_at, metadata)
       VALUES (?, 'c', 'status-wf', '', 'running', ?, ?)`
    );
    db.transaction(() => {
      for (const { id, owner, startedAt } of rows)
        insert.run(id, startedAt, JSON.stringify({ [EXECUTION_OWNER_METADATA_KEY]: owner }));
    })();
    return { cli, db };
  }

  it('--lost reads every page, counts the lost runs, and leaves out an unknown owner', async () => {
    const newest = crypto.randomUUID();
    const oldest = crypto.randomUUID();
    const { cli, db } = await install([
      { id: newest, owner: GONE, startedAt: '2026-12-01 12:00:00' },
      ...Array.from({ length: RUN_LIST_LIMIT.max }, () => ({
        id: crypto.randomUUID(),
        owner: ELSEWHERE,
        startedAt: '2026-12-01 11:00:00',
      })),
      { id: oldest, owner: GONE, startedAt: '2026-12-01 10:00:00' },
    ]);
    db.close();
    const lost = await cli<Status>('workflow', 'status', '--all', '--lost');
    expect(lost.runs.map(run => run.id)).toEqual([newest, oldest]);
    expect(lost).toMatchObject({
      runs: [{ owner: 'unreachable', attentionItems: [{ kind: 'owner_lost' }] }, {}],
      total: 2,
      next: null,
      counts: { running: RUN_LIST_LIMIT.max + 2 },
      ownerFilter: 'unreachable',
    });
  });

  it('--verbose gives the nodes workflow get --verbose gives', async () => {
    const id = crypto.randomUUID();
    const { cli, db } = await install([{ id, owner: ELSEWHERE, startedAt: '2026-12-01 10:00:00' }]);
    const insert = db.query(
      `INSERT INTO remote_agent_workflow_events
         (id, workflow_run_id, event_type, step_name, data, created_at)
       VALUES (?, ?, ?, 'plan', ?, ?)`
    );
    insert.run(crypto.randomUUID(), id, 'node_started', '{}', '2026-12-01 10:00:01');
    const output = JSON.stringify({ node_output: 'planned' });
    insert.run(crypto.randomUUID(), id, 'node_completed', output, '2026-12-01 10:00:02');
    db.close();
    const get = await cli<RunDocument>('workflow', 'get', id, '--verbose');
    const [run] = (await cli<Status>('workflow', 'status', '--all', '--verbose')).runs;
    expect(run?.nodes).toMatchObject([{ nodeId: 'plan', output: 'planned' }]);
    expect(run?.nodes).toEqual(get.nodes);
    const [plain] = (await cli<Status>('workflow', 'status', '--all')).runs;
    expect(plain).not.toHaveProperty('nodes');
  });
});

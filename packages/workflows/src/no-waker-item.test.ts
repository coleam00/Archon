import { describe, expect, mock, test } from 'bun:test';
import { join } from 'node:path';
import { getArchonWorkspacesPath } from '@archon/paths/archon-paths';
import { attentionItemWithoutRunLines } from './attention-text';
import type { WaitingStart } from './drain-failed-items';
import { noWakerItems, wakerCommands, wakerCommandsText } from './no-waker-item';
import type { WorkflowRun } from './schemas/workflow-run';
import { WAKE_SCHEDULE_INSTALL_COMMAND } from './wake-schedule-commands';

describe('work that waits for a waker while none passes', () => {
  const now = new Date('2026-12-02T12:00:00.000Z');
  const dueRun = (id: string, project: string | null): WorkflowRun => ({
    origin: null,
    id,
    workflow_name: `wf-${id}`,
    conversation_id: null,
    parent_conversation_id: null,
    codebase_id: null,
    status: 'paused',
    outcome: null,
    completed_outcome: null,
    user_message: '',
    metadata: {},
    active_phase_started_at: null,
    started_at: now,
    completed_at: null,
    last_activity_at: null,
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: project === null ? null : join(getArchonWorkspacesPath(), '_cwd', project),
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
  });
  const store = { getProjectIdentity: async () => null };
  /** What a process that watches events moves without being a waker, and whether one runs. */
  interface OffWaker {
    watched: boolean;
    rules: { sourceInstanceId: string; bindingId: string; file: string }[];
    starts: WaitingStart[];
  }
  const sourceOf = (
    runs: WorkflowRun[],
    lastPass: string | null | undefined,
    wakeWith: string[] = ['start a waker'],
    { watched = false, rules = [], starts = [] }: Partial<OffWaker> = {}
  ) => ({
    absence: async () => (lastPass === undefined ? undefined : { lastPass }),
    due: mock(async (_now: Date) => runs),
    dueQuestions: async () => [],
    eventsWatched: async () => watched,
    rules: mock(async () => rules),
    starts: mock(async () => starts),
    wakeWith: async () => wakeWith,
  });
  const rule = { sourceInstanceId: 'forge', bindingId: 'ready', file: '/e/ready.json' };
  const start = { kind: 'queued' as const, requestId: 'r1', resource: 'pool' };

  test("are one item for the install, naming each run with its project, the last pass and the host's waker commands", async () => {
    const source = sourceOf(
      [dueRun('a', 'web'), dueRun('b', 'api'), dueRun('c', 'web'), dueRun('d', null)],
      '2026-12-01T00:00:00.000Z',
      ['start a waker', 'or this one']
    );
    const items = await noWakerItems(store, source, now);
    expect(source.due).toHaveBeenCalledWith(now);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'no_waker',
      ref: 'no-waker',
      project: null,
      lastPass: '2026-12-01T00:00:00.000Z',
      wakeWith: ['start a waker', 'or this one'],
    });
    expect(
      items[0]?.continuations.map(due => [due.runId, due.workflow, due.project?.key ?? null])
    ).toEqual([
      ['a', 'wf-a', '_cwd/web'],
      ['b', 'wf-b', '_cwd/api'],
      ['c', 'wf-c', '_cwd/web'],
      ['d', 'wf-d', null],
    ]);
  });

  test('an unread rule or an undrained start alone opens the item, and its text names each with the commands', async () => {
    const [unread] = await noWakerItems(
      store,
      sourceOf([], null, ['start a waker'], { rules: [rule] }),
      now
    );
    expect(unread).toMatchObject({ continuations: [], rules: [rule], starts: [] });
    expect(unread && attentionItemWithoutRunLines(unread)).toEqual([
      '1 event, clock or attention rule starts nothing, because no waker runs on this install:',
      '  ready  (source forge)',
      'start a waker: start a waker',
    ]);
    // One an older binary recorded has no id, and is named by its receipt.
    const unprepared = ['s1', null].map(startId => ({
      kind: 'trigger' as const,
      startId,
      receiptId: 'rc1',
      bindingId: 'b1',
      workflow: 'build',
      reason: null,
    }));
    const [undrained] = await noWakerItems(
      store,
      sourceOf([], null, ['start a waker'], { starts: [start, ...unprepared] }),
      now
    );
    expect(undrained).toMatchObject({
      continuations: [],
      rules: [],
      starts: [start, ...unprepared],
    });
    expect(undrained && attentionItemWithoutRunLines(undrained)).toEqual([
      '3 starts wait for a drain, and nothing running drains them:',
      '  start r1  on pool',
      '  build  start s1',
      '  build  the start of receipt rc1 (binding b1)',
      'start a waker: start a waker',
    ]);
  });

  test('a process that watches events leaves only the continuations, and nothing else is read', async () => {
    const source = sourceOf([dueRun('a', 'web')], null, undefined, {
      watched: true,
      rules: [rule],
      starts: [start],
    });
    expect(await noWakerItems(store, source, now)).toMatchObject([
      { continuations: [{ runId: 'a' }], rules: [], starts: [] },
    ]);
    expect(source.rules).not.toHaveBeenCalled();
    expect(source.starts).not.toHaveBeenCalled();
  });

  test('are none while a waker may pass, without reading what waits, or when nothing waits', async () => {
    const passing = sourceOf([dueRun('a', 'web')], undefined, undefined, { rules: [rule] });
    expect(await noWakerItems(store, passing, now)).toEqual([]);
    expect(passing.due).not.toHaveBeenCalled();
    expect(passing.rules).not.toHaveBeenCalled();
    expect(await noWakerItems(store, sourceOf([], null), now)).toEqual([]);
  });
});

describe('the commands that start a waker', () => {
  const watch = 'archon workflow wake --watch';

  test('are the wake job, a server and the watch run by hand, without the server on the file store, which none serves', () => {
    expect(wakerCommands('database')).toEqual([
      WAKE_SCHEDULE_INSTALL_COMMAND,
      'archon serve',
      watch,
    ]);
    expect(wakerCommands('files')).toEqual([WAKE_SCHEDULE_INSTALL_COMMAND, watch]);
  });

  test('leave out the server when a `--no-wake` server asks, since it is the server that wakes none', () => {
    expect(wakerCommands('database', { noWakeServer: true })).toEqual([
      WAKE_SCHEDULE_INSTALL_COMMAND,
      watch,
    ]);
    expect(wakerCommands('files', { noWakeServer: true })).toEqual([
      WAKE_SCHEDULE_INSTALL_COMMAND,
      watch,
    ]);
  });

  test('read as one list that says how long the watch lasts', () => {
    const lasts = `${watch} (installs nothing and lasts as long as its process)`;
    expect(wakerCommandsText(wakerCommands('database'))).toBe(
      `${WAKE_SCHEDULE_INSTALL_COMMAND}, archon serve, or ${lasts}`
    );
    expect(wakerCommandsText(wakerCommands('files'))).toBe(
      `${WAKE_SCHEDULE_INSTALL_COMMAND} or ${lasts}`
    );
  });
});

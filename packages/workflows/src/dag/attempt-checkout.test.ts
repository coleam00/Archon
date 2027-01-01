// @archon-test-isolated
// @archon-test-windows
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { removeTempTree, testTimeout } from '@archon/paths/test-utils';
import type { SendQueryOptions, TurnProcesses } from '@archon/provider-contract';
import { executeDagWorkflow } from '../dag-executor';
import { serializedNodeDataSchema } from '../node-record-serialization';
import type { DagNode } from '../schemas';
import type { CheckoutHold } from './attempt-checkout';
import {
  createMockDeps,
  createMockPlatform,
  dagOptions,
  makeWorkflowRun,
  mockSendQueryDag,
  persistedEvents,
  readTranscript,
} from './test-utils';

const RUN = 'c0ffee00-run';
const retry = { max_attempts: 2, delay_ms: 1 };
const agent: DagNode = {
  id: 'repair',
  kind: 'agent',
  source: { kind: 'inline', prompt: 'Repair it' },
  retry,
};
const loop: DagNode = {
  id: 'repair',
  kind: 'loop',
  loop: { prompt: 'Repair it', until_bash: 'true', max_iterations: 1, fresh_context: false },
  retry,
};
const ended: TurnProcesses = { running: async () => [], release: () => undefined };

let home: string;
let root: string;

const gitIn = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  });
const git = (...args: string[]): string => gitIn(root, ...args);
const write = (path: string, text: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const read = (path: string): string | undefined =>
  existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : undefined;

const FILES = ['base.txt', 'both.txt', 'notes.txt', 'done.txt', 'new.txt'];
/** What an agent would find in the checkout. The run's own folders are inside it. */
function look() {
  return {
    status: git('status', '--porcelain=v2', '--branch', '--untracked-files=all')
      .split('\n')
      .filter(line => !/ (artifacts|logs|state)\//.test(line)),
    unstaged: git('diff'),
    staged: git('diff', '--cached'),
    files: FILES.map(read),
  };
}
const recovered = (): string[] =>
  git('for-each-ref', '--format=%(refname:short)', 'refs/heads/archon/recovered')
    .split(/\r?\n/)
    .filter(Boolean);

/** An interrupted repair: a commit, then a staged, an unstaged and a new file. */
function interruptedWork(): string {
  write('done.txt', 'committed\n');
  git('add', 'done.txt');
  git('commit', '-qm', 'attempt', '--', 'done.txt');
  const commit = git('rev-parse', 'HEAD').trim();
  write('both.txt', 'attempt staged\n');
  git('add', 'both.txt');
  write('both.txt', 'attempt open\n');
  write('new.txt', 'attempt new\n');
  return commit;
}

/** What a scripted attempt returns when it ends its turn with an answer that misses its format. */
const MISSED = Symbol('missed');

/**
 * Run `node` with one scripted attempt per entry of `attempts`; each fails, as transient
 * unless it returns {@link MISSED}, and the one after them succeeds.
 */
async function run(
  attempts: (() => unknown)[],
  options: {
    node?: DagNode;
    nodes?: DagNode[];
    hold?: CheckoutHold;
    /** Of every attempt, or of each in turn. */
    processes?: TurnProcesses | TurnProcesses[];
  } = {}
) {
  const seen: { prompt: string; checkout: ReturnType<typeof look> }[] = [];
  mockSendQueryDag.mockImplementation(async function* (
    prompt: string,
    _cwd: string,
    _session: string | undefined,
    query: SendQueryOptions
  ) {
    if ('processes' in options) {
      const given = options.processes;
      const processes = Array.isArray(given) ? given[seen.length] : given;
      if (processes) query.onProcesses?.(processes);
    } else query.onProcesses?.(ended);
    const attempt = attempts[seen.length];
    seen.push({ prompt, checkout: look() });
    if (attempt === undefined) {
      yield { type: 'agent_message_chunk', text: 'Repaired' };
      yield { type: 'result', sessionId: 's' };
      return;
    }
    const kind = attempt() === MISSED ? 'schema_unmet' : 'transient';
    yield { type: 'result', isError: true, failure: { class: kind, evidence: 'it failed' } };
  } as never);
  const deps = createMockDeps();
  const platform = createMockPlatform();
  await executeDagWorkflow(
    dagOptions({
      deps,
      platform,
      cwd: root,
      workflow: { name: 'repair', nodes: options.nodes ?? [options.node ?? agent] },
      workflowRun: makeWorkflowRun(RUN),
      checkoutHold: 'hold' in options ? options.hold : 'own',
    })
  );
  const recoveries = persistedEvents(deps.store)
    .filter(event => event.event_type === 'node_retry_scheduled')
    .map(event => serializedNodeDataSchema.parse(event.data).checkout_recovery);
  const messages = (platform.sendMessage as unknown as { mock: { calls: string[][] } }).mock.calls
    .map(call => call[1])
    .filter(message => message.includes('Retrying in'));
  const notices = (await readTranscript(join(root, 'logs'), RUN))
    .filter(line => line.type === 'notice')
    .map(line => String(line.content));
  return { seen, recoveries, messages, notices };
}

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'attempt-checkout-')));
  root = join(home, 'repo');
  mkdirSync(root);
  git('init', '-q', '-b', 'work');
  git('config', 'core.autocrlf', 'false');
  write('base.txt', 'base\n');
  write('both.txt', 'base\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  // Edits open before the first attempt.
  write('both.txt', 'staged before\n');
  git('add', 'both.txt');
  write('both.txt', 'open before\n');
  write('notes.txt', 'notes before\n');
});
afterEach(() => removeTempTree(home));

describe('a retried attempt', () => {
  test.each([
    ['an agent node', agent],
    ['a loop iteration', loop],
  ])(
    'of %s starts from the first checkout, and each interrupted one is on its own branch',
    async (_, node) => {
      const before = look();
      let commit = '';
      const { seen, recoveries, messages, notices } = await run(
        [() => (commit = interruptedWork()), () => write('new.txt', 'second attempt\n')],
        { node }
      );

      expect(seen.map(one => one.checkout)).toEqual([before, before, before]);
      const branches = recoveries.map(recovery => recovery?.branch ?? '');
      expect(recoveries.map(recovery => recovery?.outcome)).toEqual(['put_back', 'put_back']);
      expect(recovered().sort()).toEqual([...branches].sort());
      expect(branches[0]).toMatch(/^archon\/recovered\/c0ffee00-repair/);

      const saved = (branch: string, path: string): string => git('show', `${branch}:${path}`);
      expect(saved(branches[0], 'done.txt')).toBe('committed\n');
      expect(saved(branches[0], 'both.txt')).toBe('attempt open\n');
      expect(saved(`${branches[0]}^`, 'both.txt')).toBe('attempt staged\n');
      expect(saved(branches[0], 'new.txt')).toBe('attempt new\n');
      expect(saved(branches[0], 'notes.txt')).toBe('notes before\n');
      // Exits 1, and so throws, when the interrupted commit is not on the branch.
      git('merge-base', '--is-ancestor', commit, branches[0]);
      expect(saved(branches[1], 'new.txt')).toBe('second attempt\n');

      // The next attempt, the operator and the transcript are told the same branch.
      expect(seen[0].prompt).toBe('Repair it');
      expect(seen[1].prompt).toContain(`\`${branches[0]}\``);
      expect(seen[2].prompt).toContain(`\`${branches[0]}\` and \`${branches[1]}\``);
      for (const [i, branch] of branches.entries()) {
        expect(messages[i]).toContain(branch);
        expect(notices[i]).toContain(branch);
      }
    },
    testTimeout(15_000)
  );

  test('that changed nothing leaves no branch', async () => {
    const { seen, recoveries } = await run([() => undefined]);
    expect(recoveries).toEqual([{ outcome: 'unchanged' }]);
    expect(recovered()).toEqual([]);
    expect(seen[1].prompt).toContain('did not finish');
  });

  test('whose layer neighbour was skipped is put back', async () => {
    const review = { id: 'review', kind: 'exec', runtime: 'sh', script: 'echo approve' };
    const after = { ...agent, depends_on: ['review'] };
    const nodes = [
      review,
      { ...after, when: "$review.output == 'approve'" },
      { ...after, id: 'stop', when: "$review.output == 'reject'" },
    ] as unknown as DagNode[];
    const before = look();
    const { seen, recoveries } = await run([interruptedWork], { nodes });
    expect(recoveries.map(recovery => recovery?.outcome)).toEqual(['put_back']);
    expect(seen[1].checkout).toEqual(before);
  });

  test('inside a loop group that runs alone is put back', async () => {
    const group = {
      id: 'group',
      kind: 'loop_group',
      loop_group: { nodes: [agent], until_bash: 'true', max_iterations: 1 },
    } as unknown as DagNode;
    const before = look();
    const { seen, recoveries } = await run([interruptedWork], { node: group });
    expect(recoveries.map(recovery => recovery?.outcome)).toEqual(['put_back']);
    expect(seen[1].checkout).toEqual(before);
  });
});

describe('an attempt whose answer missed its format', () => {
  test.each([
    ['an agent node', agent],
    ['a loop iteration', loop],
  ])('of %s leaves its work to the next one', async (_, node) => {
    let left: ReturnType<typeof look> | undefined;
    const { seen, recoveries, messages } = await run(
      [() => (interruptedWork(), (left = look()), MISSED)],
      { node }
    );
    expect(recoveries).toMatchObject([{ outcome: 'kept', reason: 'answer_missed_format' }]);
    expect(seen[1].checkout).toEqual(left!);
    expect(recovered()).toEqual([]);
    const detail = recoveries[0]?.detail ?? '';
    for (const told of [seen[1].prompt, messages[0]]) expect(told).toContain(detail);
  });

  test('keeps its work when a later attempt is cut off and put back', async () => {
    let left: ReturnType<typeof look> | undefined;
    const { seen, recoveries } = await run([
      () => (git('switch', '-q', '-c', 'topic'), interruptedWork(), (left = look()), MISSED),
      () => write('new.txt', 'second attempt\n'),
    ]);
    expect(recoveries.map(one => one?.outcome)).toEqual(['kept', 'put_back']);
    expect(seen[2].checkout).toEqual(left!);
    const branch = recoveries[1]?.branch ?? '';
    expect(git('show', `${branch}:new.txt`)).toBe('second attempt\n');
    for (const told of [recoveries[0]?.detail ?? '', branch, '`topic`'])
      expect(seen[2].prompt).toContain(told);
  });
});

describe('a branch the attempt made is left alone and named to the next one', () => {
  const tip = (branch: string): string => git('rev-parse', `refs/heads/${branch}`);
  const commitNothing = (): string => git('commit', '-qm', 'attempt', '--allow-empty', '--only');

  test('when the checkout is put back, unlike a branch from before', async () => {
    git('branch', 'older-topic');
    const names = ['older-topic', 'second-topic', 'first-topic'];
    let left: string[] = [];
    const { seen, recoveries } = await run([
      () => {
        git('switch', '-q', 'older-topic');
        commitNothing();
        git('switch', '-q', '-c', 'second-topic');
        commitNothing();
        git('switch', '-q', '-c', 'first-topic', 'work');
        interruptedWork();
        left = names.map(tip);
      },
    ]);
    expect(recoveries.map(recovery => recovery?.outcome)).toEqual(['put_back']);
    expect(names.map(tip)).toEqual(left);
    for (const named of ['`first-topic`', '`second-topic`', `\`${recoveries[0]?.branch}\``])
      expect(seen[1].prompt).toContain(named);
    expect(seen[1].prompt).not.toContain('older-topic');
  });

  test('when the checkout is unchanged, without the branches of other worktrees', async () => {
    git('worktree', 'add', '-q', '-b', 'older-neighbour', join(home, 'older'));
    const { seen, recoveries } = await run([
      () => {
        git('branch', 'first-topic');
        git('worktree', 'remove', join(home, 'older'));
        git('worktree', 'add', '-q', '-b', 'newer-neighbour', join(home, 'newer'));
      },
    ]);
    expect(recoveries).toEqual([{ outcome: 'unchanged' }]);
    expect(seen[1].prompt).toContain('`first-topic`');
    expect(seen[1].prompt).not.toContain('neighbour');
  });

  test('when the checkout is kept on it', async () => {
    const { seen, recoveries } = await run(
      [() => (git('switch', '-q', '-c', 'first-topic'), interruptedWork())],
      { processes: { ...ended, running: async () => [4242] } }
    );
    expect(recoveries.map(recovery => recovery?.reason)).toEqual(['processes_running']);
    expect(git('symbolic-ref', '--short', 'HEAD').trim()).toBe('first-topic');
    expect(seen[1].prompt).toContain('`first-topic`');
  });
});

describe('the checkout stays as the attempt left it', () => {
  test('while a process of an earlier attempt still runs', async () => {
    let alive = true;
    const survivor = { ...ended, running: async () => (alive ? [4242] : []) };
    const { recoveries } = await run(
      [interruptedWork, () => write('new.txt', 'second attempt\n'), () => (alive = false)],
      {
        node: { ...agent, retry: { ...retry, max_attempts: 3 } } as DagNode,
        processes: [survivor, ended, ended, ended],
      }
    );
    expect(recoveries.map(one => one?.reason ?? one?.outcome)).toEqual([
      'processes_running',
      'processes_running',
      'put_back',
    ]);
  });

  const pushed = (): void => {
    const upstream = join(home, 'upstream.git');
    gitIn(home, 'init', '-q', '--bare', upstream);
    git('remote', 'add', 'origin', upstream);
    interruptedWork();
    git('push', '-q', 'origin', 'work');
  };
  const merging = (): void => {
    interruptedWork();
    writeFileSync(join(root, '.git', 'MERGE_HEAD'), git('rev-parse', 'HEAD'));
  };
  type RunOptions = Parameters<typeof run>[1];
  const still = { ...ended, running: async () => [4242] };
  const unknown = {
    ...ended,
    running: async () => {
      throw new Error('no listing');
    },
  };
  const cases: [string, () => void, RunOptions][] = [
    ['not_made_for_run', interruptedWork, { hold: 'not_made_for_run' }],
    ['shared', interruptedWork, { hold: 'shared' }],
    ['processes_running', interruptedWork, { processes: still }],
    ['processes_unknown', interruptedWork, { processes: unknown }],
    ['processes_unknown', interruptedWork, { processes: undefined }],
    ['operation_in_progress', merging, {}],
    ['pushed', pushed, {}],
    // A branch named `archon` leaves no room for one below it.
    ['save_failed', () => (interruptedWork(), git('branch', 'archon')), {}],
  ];
  test.each(cases)('%s', async (reason, attempt, options) => {
    let left: ReturnType<typeof look> | undefined;
    const { seen, recoveries, messages, notices } = await run(
      [() => (attempt(), (left = look()))],
      options
    );
    expect(recoveries).toEqual([
      { outcome: 'kept', reason, detail: expect.any(String) as unknown as string },
    ]);
    expect(seen[1].checkout).toEqual(left!);
    expect(recovered()).toEqual([]);
    const detail = recoveries[0]?.detail ?? '';
    for (const told of [seen[1].prompt, messages[0], notices[0]]) expect(told).toContain(detail);
  });

  test('when it is saved but cannot be put back, and the branch is named', async () => {
    const { seen, recoveries } = await run([
      () => (interruptedWork(), writeFileSync(join(root, '.git', 'index.lock'), '')),
    ]);
    const [branch] = recovered();
    expect(recoveries[0]).toMatchObject({ outcome: 'kept', reason: 'not_put_back', branch });
    expect(seen[1].checkout.files).toContain('attempt new\n');
    expect(seen[1].prompt).toContain(branch);
  });

  test('beside another step of the same layer', async () => {
    const other: DagNode = { ...agent, id: 'other' } as DagNode;
    const { recoveries } = await run([interruptedWork], { nodes: [agent, other] });
    expect(recoveries.map(recovery => recovery?.reason)).toEqual(['shared']);
    expect(read('new.txt')).toBe('attempt new\n');
  });

  test('for a retried bash node, whose retry says nothing about it', async () => {
    const bash = {
      id: 'deploy',
      kind: 'exec',
      runtime: 'sh',
      script: 'if [ -f new.txt ]; then echo again; else echo first > new.txt; exit 1; fi',
      retry: { ...retry, on_error: 'all' },
    } as unknown as DagNode;
    const { recoveries } = await run([], { node: bash });
    expect(recoveries).toEqual([undefined]);
    expect(read('new.txt')?.trim()).toBe('first');
  });
});

test('a recovery another version recorded still reads', () => {
  const checkout_recovery = { outcome: 'kept', reason: 'a_later_reason', added: 1 };
  expect(serializedNodeDataSchema.parse({ checkout_recovery }).checkout_recovery).toEqual({
    outcome: 'kept',
    reason: 'a_later_reason',
  });
});

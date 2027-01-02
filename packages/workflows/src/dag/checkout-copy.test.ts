// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, it, type mock } from 'bun:test';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileAsync } from '@archon/git';
import { removeTempTree } from '@archon/paths/test-utils';
import { executeDagWorkflow } from '../dag-executor';
import type { WorkflowDeps } from '../deps';
import type { AgentNode, DagNode, ExecNode } from '../schemas';
import {
  createMockDeps,
  createMockPlatform,
  dagOptions,
  makeWorkflowRun,
  mockClaudeCapabilities,
  mockGetAgentProviderDag,
  mockSendQueryDag,
  readTranscript,
} from './test-utils';

let repo: string;

const git = async (...args: string[]): Promise<string> =>
  (
    await execFileAsync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
      cwd: repo,
    })
  ).stdout;
const write = (path: string, text: string): Promise<void> => writeFile(join(repo, path), text);
const read = (path: string): Promise<string> => readFile(join(repo, path), 'utf-8');

beforeEach(async () => {
  repo = await realpath(await mkdtemp(join(tmpdir(), 'checkout-copy-')));
  await git('init', '-q', '-b', 'work');
  await git('config', 'core.autocrlf', 'false');
  await write('.gitignore', 'artifacts/\nlogs/\nstate/\ndeps/\n');
  await write('a.txt', 'a\n');
  await write('b.txt', 'b\n');
  await git('add', '-A');
  await git('commit', '-qm', 'init');
});
afterEach(() => removeTempTree(repo));

const step = (id: string, script: string): ExecNode => ({
  id,
  kind: 'exec',
  runtime: 'sh',
  script,
  mutates_checkout: false,
});

/** Waits until all of `ids` have started, so what one of them does lands while all run. */
const meet = (self: string, ids: string[]): string =>
  `touch "$ARTIFACTS_DIR/at-${self}"; for id in ${ids.join(' ')}; do i=0; ` +
  'while [ ! -f "$ARTIFACTS_DIR/at-$id" ]; do i=$((i+1)); [ $i -gt 100 ] && exit 1; sleep 0.1; done; done; ';

/** Ends once the writer has written. */
const waitForWrite =
  'i=0; while [ ! -f "$ARTIFACTS_DIR/wrote" ]; do i=$((i+1)); [ $i -gt 100 ] && exit 1; sleep 0.1; done';

async function run(
  nodes: DagNode[],
  extra: Partial<WorkflowDeps> = {}
): Promise<{ failures: Map<string, string>; completed: string[]; notices: string[] }> {
  await mkdir(join(repo, 'artifacts'), { recursive: true });
  const deps = { ...createMockDeps(), ...extra };
  await executeDagWorkflow(
    dagOptions({
      deps,
      platform: createMockPlatform(),
      conversationId: 'conv',
      cwd: repo,
      workflow: { name: 'copies', nodes },
      workflowRun: makeWorkflowRun('copies-run'),
    })
  );
  const events = (
    (deps.store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls as [
      { event_type: string; step_name?: string; data?: { error?: string } },
    ][]
  ).map(([event]) => event);
  const of = (type: string) => events.filter(event => event.event_type === type);
  return {
    failures: new Map(of('node_failed').map(e => [e.step_name ?? '', e.data?.error ?? ''])),
    completed: of('node_completed').map(event => event.step_name ?? ''),
    notices: (await readTranscript(join(repo, 'logs'), 'copies-run'))
      .filter(entry => entry.type === 'notice')
      .map(entry => String(entry.content)),
  };
}

describe('read-only steps side by side', () => {
  it('a write fails only its step, on a checkout with staged, unstaged and new files', async () => {
    await write('a.txt', 'staged\n');
    await git('add', 'a.txt');
    await write('a.txt', 'open\n');
    await write('new.txt', 'new\n');
    const look = async () => ({
      status: await git('status', '--porcelain=v2', '--branch'),
      files: await Promise.all(['a.txt', 'b.txt', 'new.txt'].map(read)),
    });
    const before = await look();
    const seen = '{ git status --porcelain; git show :a.txt; cat a.txt new.txt; }';
    const ids = ['writer', 'first', 'second'];
    const { failures, completed } = await run([
      step('writer', `${meet('writer', ids)}echo x >> b.txt; touch "$ARTIFACTS_DIR/wrote"`),
      ...['first', 'second'].map(id =>
        step(id, `${meet(id, ids)}${seen} > "$ARTIFACTS_DIR/${id}"; ${waitForWrite}`)
      ),
    ]);
    expect([...failures.keys()]).toEqual(['writer']);
    expect(failures.get('writer')).toContain('b.txt');
    expect(completed).toEqual(expect.arrayContaining(['first', 'second']));
    const expected = 'MM a.txt\n?? new.txt\nstaged\nopen\nnew\n';
    expect(await read('artifacts/first')).toBe(expected);
    expect(await read('artifacts/second')).toBe(expected);
    expect(await look()).toEqual(before);
    expect((await git('worktree', 'list')).trim().split('\n')).toHaveLength(1);
  });

  it('a write to the checkout itself by its full path still fails the step', async () => {
    const { failures } = await run([
      step('writer', `echo x >> '${repo}/b.txt'`),
      step('reader', 'cat b.txt'),
    ]);
    expect(failures.get('writer')).toContain('b.txt');
  });

  it('steps share a checkout in an unfinished merge, and the run says so', async () => {
    await git('switch', '-qc', 'other');
    await write('a.txt', 'theirs\n');
    await git('commit', '-qam', 'theirs');
    await git('switch', '-q', 'work');
    await write('a.txt', 'ours\n');
    await git('commit', '-qam', 'ours');
    await git('merge', 'other').catch(() => undefined);
    // Only the checkout itself holds the merge: in a copy, `.git` is a file.
    const { failures, completed, notices } = await run(
      ['first', 'second'].map(id => step(id, 'test -f .git/MERGE_HEAD'))
    );
    expect(failures.size).toBe(0);
    expect(completed).toEqual(expect.arrayContaining(['first', 'second']));
    expect(notices).toHaveLength(1);
  });

  it("the project's setup gives a copy its ignored files and changes nothing else in it", async () => {
    const { failures } = await run(
      ['first', 'second'].map(id => step(id, `cat deps/lib a.txt > "$ARTIFACTS_DIR/${id}"`)),
      {
        setUpCheckoutCopy: async ({ copy }) => {
          await mkdir(join(copy, 'deps'));
          await writeFile(join(copy, 'deps', 'lib'), 'installed\n');
          await writeFile(join(copy, 'a.txt'), 'edited by setup\n');
          return [];
        },
      }
    );
    expect(failures.size).toBe(0);
    expect(await read('artifacts/first')).toBe('installed\na\n');
  });

  it('a step that resumes the session of another step works where that session was made', async () => {
    const cwds = new Map<string, string>();
    mockSendQueryDag.mockImplementation(async function* (prompt: string, cwd: string, session) {
      cwds.set(prompt, cwd);
      yield { type: 'agent_message_chunk', text: prompt };
      yield { type: 'result', sessionId: `${prompt}-session`, ...(session && { resumed: true }) };
    });
    mockGetAgentProviderDag.mockImplementation(() => ({
      sendQuery: mockSendQueryDag,
      checkCredential: async () => ({ state: 'not_checked' as const, source: 'native' as const }),
      listModels: async () => ({ state: 'unsupported' as const }),
      getType: () => 'claude',
      getCapabilities: mockClaudeCapabilities,
    }));
    const agent = (id: string, fields: Partial<AgentNode> = {}): AgentNode => ({
      id,
      kind: 'agent',
      source: { kind: 'inline', prompt: id },
      ...fields,
    });
    const beside = { depends_on: ['source'], mutates_checkout: false };
    const { failures } = await run([
      agent('source'),
      agent('resumer', { ...beside, context: { resume: 'source' } }),
      agent('reader', beside),
    ]);
    expect(failures.size).toBe(0);
    expect(cwds.get('resumer')).toBe(repo);
    expect(cwds.get('reader')).not.toBe(repo);
  });
});

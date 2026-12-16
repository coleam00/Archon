// @archon-test-isolated
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { canonicalPath } from '@archon/paths/canonical-path';
import { removeTempTree } from '@archon/paths/test-utils';
import { readWorkflowSourceState } from '@archon/workflows/schemas/workflow-run';
import { capturedSourceRoots, loadWorkflowSource } from '@archon/workflows/workflow-source';
import { loadCommandPrompt } from '@archon/workflows/load-command-prompt';
import { workflowRunCommand } from './workflow-run-owned';
import { captureWorkflowCommand } from '../test-support/command';
import {
  stopDetachedTestOwner,
  waitForDetachedTestOwnerExit,
} from '../test-support/detached-owner';
import { DETACHED_RUN_OWNER_ENV } from '../utils/detached-run-control';

const CLI_ENTRY = join(import.meta.dir, '..', 'cli.ts');
const roots: string[] = [];
const activeRuns = new Map<string, { home: string; pidFile: string }>();
const observers = new Map<string, Database>();

afterEach(async () => {
  const savedHome = process.env.ARCHON_HOME;
  try {
    for (const [id, owner] of activeRuns) {
      process.env.ARCHON_HOME = owner.home;
      await stopDetachedTestOwner(id, owner.pidFile);
    }
  } finally {
    if (savedHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = savedHome;
  }
  activeRuns.clear();
  for (const db of observers.values()) db.close();
  observers.clear();
  for (const root of roots.splice(0)) await removeTempTree(root);
});

interface Fixture {
  root: string;
  repo: string;
  target: string;
  source: string;
  home: string;
  priorId: string;
  entry: string;
  ownerPidFile: string;
}

interface RunRow {
  id: string;
  status: string;
  working_path: string;
  metadata: string;
  adopted_from_run_id: string | null;
}

function observer(fixture: Fixture): Database {
  let db = observers.get(fixture.home);
  if (!db) {
    db = new Database(join(fixture.home, 'archon.db'), { readonly: true });
    observers.set(fixture.home, db);
    db.run('PRAGMA busy_timeout = 5000');
  }
  return db;
}

function readRun(fixture: Fixture, id: string): RunRow {
  // Keep one observer connection through child startup, with no statement or
  // read transaction held between polls.
  const stmt = observer(fixture).prepare<RunRow, [string]>(
    'SELECT * FROM remote_agent_workflow_runs WHERE id = ?'
  );
  try {
    const row = stmt.get(id);
    if (!row) throw new Error(`Missing run ${id}`);
    return row;
  } finally {
    stmt.finalize();
  }
}

function runCli(fixture: Fixture, args: string[]): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, [fixture.entry, ...args], {
    cwd: fixture.root,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      ARCHON_HOME: fixture.home,
      DATABASE_URL: '',
      ARCHON_TELEMETRY_DISABLED: '1',
    },
  });
  if (result.error) throw result.error;
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function writePack(root: string, vintage: string): void {
  for (const folder of ['workflows', 'scripts', 'prompts']) {
    mkdirSync(join(root, '.archon', folder), { recursive: true });
  }
  writeFileSync(join(root, '.archon', 'config.yaml'), 'commands:\n  folder: .archon/prompts\n');
  writeFileSync(join(root, '.archon', 'prompts', 'source-command.md'), `${vintage} command\n`);
  writeFileSync(
    join(root, '.archon', 'workflows', 'adopt-source.yaml'),
    `name: adopt-source\ndescription: ${vintage}\n` +
      'inputs:\n  token:\n    required: true\n' +
      'nodes:\n  - id: settled\n    bash: echo settled\n' +
      '  - id: probe\n    depends_on: [settled]\n    script: source-probe\n    runtime: bun\n' +
      `    with:\n      author: ${vintage}\n`
  );
  writeFileSync(
    join(root, '.archon', 'scripts', 'source-probe.ts'),
    `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
writeFileSync('source-result.json', JSON.stringify({
  vintage: ${JSON.stringify(vintage)},
  author: process.env.INPUTS_AUTHOR,
  cwd: process.cwd(),
  input: process.env.INPUTS_TOKEN,
  command: readFileSync(join(import.meta.dir, '..', 'prompts', 'source-command.md'), 'utf8'),
}));
if (!existsSync('allow-finish')) process.exit(23);
`
  );
}

async function makeFixture(): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'archon-adopt-source-'));
  roots.push(root);
  const entry = join(root, 'entry.ts');
  const ownerPidFile = join(root, 'owner.pid');
  writeFileSync(
    entry,
    `
import { writeFileSync } from 'node:fs';
if (process.env[${JSON.stringify(DETACHED_RUN_OWNER_ENV)}] === '1') writeFileSync(${JSON.stringify(ownerPidFile)}, String(process.pid));
await import(${JSON.stringify(CLI_ENTRY)});
`
  );
  const repo = join(root, 'repo');
  const target = join(root, 'target');
  const source = join(root, 'source');
  mkdirSync(repo);
  const git = (args: string[]): void => {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 10_000 });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  };
  git(['init', '-q']);
  writeFileSync(join(repo, 'tracked.txt'), 'committed\n');
  git(['add', 'tracked.txt']);
  git([
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '-qm',
    'fixture',
  ]);
  git(['worktree', 'add', '-qb', 'fixture-lane', target]);
  writeFileSync(join(target, 'tracked.txt'), 'dirty tracked change\n');
  writeFileSync(join(target, 'untracked.txt'), 'dirty untracked change\n');
  writePack(source, 'old source');
  const fixture: Fixture = {
    root,
    entry,
    ownerPidFile,
    repo: await canonicalPath(repo),
    target: await canonicalPath(target),
    source: await canonicalPath(source),
    home: join(root, 'home'),
    priorId: '',
  };
  // A real first run supplies the old capture. Adoption must capture the freshly
  // selected authoring directory, not reuse this run's earlier source bytes.
  const prior = await captureWorkflowCommand(fixture.home, host =>
    workflowRunCommand(host, fixture.repo, 'adopt-source', '', {
      discoveryCwd: fixture.source,
      noWorktree: true,
      inputs: ['token=old'],
    })
  );
  expect(prior.output).toContain('probe');
  expect(prior.status).toBe(1);
  const db = new Database(join(fixture.home, 'archon.db'));
  const priorRun = db.prepare<{ id: string; codebase_id: string; started_at: string }, []>(
    'SELECT id, codebase_id, started_at FROM remote_agent_workflow_runs'
  );
  try {
    const row = priorRun.get();
    if (!row) throw new Error(prior.output);
    fixture.priorId = row.id;
    db.run('UPDATE remote_agent_workflow_runs SET working_path = ? WHERE id = ?', [
      fixture.target,
      row.id,
    ]);
    db.run(
      `INSERT INTO remote_agent_isolation_environments
      (codebase_id, workflow_type, workflow_id, working_path, branch_name, created_at)
      VALUES (?, 'task', ?, ?, 'fixture-lane', ?)`,
      [row.codebase_id, row.id, fixture.target, row.started_at]
    );
  } finally {
    priorRun.finalize();
    db.close();
  }
  expect(readRun(fixture, fixture.priorId).status).toBe('failed');
  writePack(source, 'fresh source');
  return fixture;
}

async function adopt(fixture: Fixture, detached: boolean, explicit: boolean): Promise<RunRow> {
  const conversation = crypto.randomUUID();
  const result = detached
    ? runCli(fixture, [
        'workflow',
        'run',
        'adopt-source',
        '--cwd',
        fixture.repo,
        '--adopt',
        fixture.priorId,
        '--input',
        'token=selected',
        '--conversation-id',
        conversation,
        // Relative on purpose: the detached child changes cwd and must receive the
        // canonical source forwarded by the public parser.
        ...(explicit ? ['--workflow-source', 'source'] : []),
        '--detach',
        '--json',
      ])
    : await captureWorkflowCommand(fixture.home, host =>
        workflowRunCommand(host, fixture.repo, 'adopt-source', '', {
          adoptRunId: fixture.priorId,
          inputs: ['token=selected'],
          conversationId: conversation,
          ...(explicit ? { discoveryCwd: fixture.source } : {}),
        })
      );
  let id: string;
  if (detached) {
    expect(result.status).toBe(0);
    const ack = JSON.parse(result.output) as { runId: string };
    id = ack.runId;
    activeRuns.set(id, { home: fixture.home, pidFile: fixture.ownerPidFile });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const row = readRun(fixture, id);
      if (['completed', 'failed'].includes(row.status)) {
        await waitForDetachedTestOwnerExit(fixture.ownerPidFile);
        activeRuns.delete(id);
        break;
      }
      await Bun.sleep(25);
    }
    const log = readFileSync(
      join(fixture.home, 'logs', `detached-run-${conversation}.log`),
      'utf8'
    );
    if (activeRuns.has(id)) throw new Error(`Detached owner did not finish:\n${log}`);
    expect(log).toContain('probe');
  } else {
    expect(result.output).toContain('probe');
    expect(result.status).toBe(1);
    const stmt = observer(fixture).prepare<{ id: string }, [string]>(
      'SELECT id FROM remote_agent_workflow_runs WHERE adopted_from_run_id = ?'
    );
    try {
      const row = stmt.get(fixture.priorId);
      if (!row) throw new Error(result.output);
      id = row.id;
    } finally {
      stmt.finalize();
    }
  }
  return readRun(fixture, id);
}

function expectProbe(fixture: Fixture, vintage: string): void {
  expect(JSON.parse(readFileSync(join(fixture.target, 'source-result.json'), 'utf8'))).toEqual({
    vintage,
    author: vintage,
    cwd: fixture.target,
    input: 'selected',
    command: `${vintage} command\n`,
  });
  expect(readFileSync(join(fixture.target, 'tracked.txt'), 'utf8')).toBe('dirty tracked change\n');
  expect(readFileSync(join(fixture.target, 'untracked.txt'), 'utf8')).toBe(
    'dirty untracked change\n'
  );
}

// The target always carries a conflicting pack, so the explicit source must win over the
// adopted lane. The detached case keeps the CLI boundary: the public parser canonicalises
// the relative source for a child that changes cwd, and a cold resume in a third process
// executes the frozen capture. With no explicit source the invoking checkout and the
// adopted lane disagree, and the detached child must recapture from the lane itself: the
// detach launcher forwards no source (workflow-detach.test.ts).
describe('public CLI adopted workflow source', () => {
  for (const detached of [false, true]) {
    test(`explicit source wins over a conflicting target, detached=${String(detached)}`, async () => {
      const fixture = await makeFixture();
      writePack(fixture.target, 'conflicting target');
      const missingInput = detached
        ? runCli(fixture, [
            'workflow',
            'run',
            'adopt-source',
            '--cwd',
            fixture.repo,
            '--workflow-source',
            fixture.source,
            '--adopt',
            fixture.priorId,
            '--detach',
            '--json',
          ])
        : await captureWorkflowCommand(fixture.home, host =>
            workflowRunCommand(host, fixture.repo, 'adopt-source', '', {
              discoveryCwd: fixture.source,
              adoptRunId: fixture.priorId,
            })
          );
      expect(missingInput.status).toBe(1);
      expect(missingInput.output).toContain("requires input 'token'");
      const run = await adopt(fixture, detached, true);
      expect(run.status).toBe('failed');
      expect(run.working_path).toBe(fixture.target);
      expect(run.adopted_from_run_id).toBe(fixture.priorId);
      expectProbe(fixture, 'fresh source');
      const state = readWorkflowSourceState(JSON.parse(run.metadata));
      if (state.kind !== 'recorded') throw new Error('Adopting run did not record its source');
      expect(await canonicalPath(state.record.origin)).toBe(await canonicalPath(fixture.source));
      expect(state.record.source_config?.command_folder).toBe('.archon/prompts');
      expect(JSON.parse(run.metadata).dispatch?.source).toBe('project');
      const capture = await loadWorkflowSource(
        state.record.root,
        state.record.digest,
        state.record.source_config
      );
      expect(
        await loadCommandPrompt(
          {
            loadConfig: async () => {
              throw new Error('Command lookup must use the captured source config');
            },
          },
          fixture.target,
          'source-command',
          undefined,
          capturedSourceRoots(capture.anchor)
        )
      ).toEqual({ success: true, content: 'fresh source command\n' });
      expect(
        readFileSync(
          join(state.record.root, 'project', '.archon', 'prompts', 'source-command.md'),
          'utf8'
        )
      ).toBe('fresh source command\n');

      if (!detached) return;
      // Both live trees now disagree with the frozen run, and the external
      // condition that failed probe is resolved. Resume must execute its capture.
      writePack(fixture.source, 'later source');
      writePack(fixture.target, 'later target');
      writeFileSync(join(fixture.target, 'allow-finish'), 'ready');
      const resumed = runCli(fixture, [
        'workflow',
        'resume',
        '--run',
        run.id,
        '--cwd',
        fixture.repo,
      ]);
      expect(resumed.status, resumed.output).toBe(0);
      // The resume returns once its detached owner claimed the run; that owner finishes it.
      activeRuns.set(run.id, { home: fixture.home, pidFile: fixture.ownerPidFile });
      const deadline = Date.now() + 30_000;
      while (readRun(fixture, run.id).status === 'running' && Date.now() < deadline)
        await Bun.sleep(25);
      expect(readRun(fixture, run.id).status).toBe('completed');
      await waitForDetachedTestOwnerExit(fixture.ownerPidFile);
      activeRuns.delete(run.id);
      expectProbe(fixture, 'fresh source');
    }, 120_000);
  }

  for (const detached of [false, true]) {
    test(`default source follows the adopted lane, detached=${String(detached)}`, async () => {
      const fixture = await makeFixture();
      writePack(fixture.repo, 'invoking checkout');
      writePack(fixture.target, 'adopted lane');
      const run = await adopt(fixture, detached, false);
      expect(run.status).toBe('failed');
      expectProbe(fixture, 'adopted lane');
      const state = readWorkflowSourceState(JSON.parse(run.metadata));
      if (state.kind !== 'recorded') throw new Error('Adopting run did not record its source');
      expect(await canonicalPath(state.record.origin)).toBe(await canonicalPath(fixture.target));
      await loadWorkflowSource(state.record.root, state.record.digest, state.record.source_config);
      // The adopted run's source is published to the shared store under the key it recorded.
      expect(basename(realpathSync(state.record.root))).toBe(state.record.store_key ?? '');
    }, 120_000);
  }
});

test('CLI adoption refuses a worktree from another clone before lane capture or execution', async () => {
  const fixture = await makeFixture();
  const other = join(fixture.root, 'other-clone');
  const clone = spawnSync('git', ['clone', '-q', fixture.repo, other], { encoding: 'utf8' });
  expect(clone.status).toBe(0);
  const foreignWorktree = join(fixture.root, 'foreign-worktree');
  const worktree = spawnSync(
    'git',
    ['-C', other, 'worktree', 'add', '-qb', 'fixture-lane', foreignWorktree, 'HEAD'],
    { encoding: 'utf8' }
  );
  expect(worktree.status).toBe(0);
  const foreignPath = await canonicalPath(foreignWorktree);
  writePack(fixture.repo, 'parent source');
  writePack(foreignPath, 'foreign source');
  const db = new Database(join(fixture.home, 'archon.db'));
  try {
    db.run('UPDATE remote_agent_isolation_environments SET working_path = ?', [foreignPath]);
    db.run('UPDATE remote_agent_workflow_runs SET working_path = ?', [foreignPath]);
  } finally {
    db.close();
  }
  const before = observer(fixture)
    .query('SELECT metadata FROM remote_agent_isolation_environments')
    .all();
  const result = await captureWorkflowCommand(fixture.home, host =>
    workflowRunCommand(host, fixture.repo, 'adopt-source', '', {
      adoptRunId: fixture.priorId,
      inputs: ['token=selected'],
    })
  );
  expect(result.status).toBe(1);
  expect(result.output).toContain('belongs to a different clone');
  expect(result.output).not.toContain('worktree_adopted');
  expect(result.output).not.toContain(`"sourceRoot":${JSON.stringify(foreignPath)}`);
  expect(
    observer(fixture).query('SELECT metadata FROM remote_agent_isolation_environments').all()
  ).toEqual(before);
  expect(observer(fixture).query('SELECT id FROM remote_agent_workflow_runs').all()).toHaveLength(
    1
  );
  expect(existsSync(join(foreignWorktree, 'source-result.json'))).toBe(false);
});

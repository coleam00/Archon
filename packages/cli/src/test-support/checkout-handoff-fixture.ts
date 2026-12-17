import { expect, setDefaultTimeout } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerLocalProject } from '@archon/core/handlers/register-local-project';
import { OPERATOR_START_SOURCE_ACTOR } from '@archon/workflows/schemas/resource-start';
import type { createWorkflowStore as WorkflowStoreFactory } from '@archon/core/workflows/store-adapter';
import type { CommandOutput } from './command';
import { type CliRoute, route, runRoute } from './cli-route';
import { captureCommand, captureWorkflowCommand } from './command';
import { settle } from './in-process-executor';

// Every spec that imports this fixture runs its CLI commands in process, several runs per
// test. That takes a few seconds on macOS and four to six times longer on Windows, past the
// 20 s default. A test that times out leaves its run going in the test process and fails the
// next test too, so the specs built on this fixture get a 60 s budget.
setDefaultTimeout(60_000);

/**
 * A loop made of runs on one checkout: build, then a read-only check on the built commit,
 * then build again on the same branch, through run-ended bindings with
 * `checkout: "ended-run"`; the same hand-off from a run that left asks
 * (`checkout: "asking-run"`) and from one that left a wait (`checkout: "waiting-run"`).
 * Real git and SQLite; every command and every start it hands off run in this process. A
 * file that imports this must start with `// @archon-test-isolated`.
 */

// Each build adds one commit and publishes it, so nothing but the hand-off keeps its worktree.
const BUILD = `name: build
description: Add a commit.
returns: { node: commit, outcome: outcome }
nodes:
  - id: commit
    bash: |
      set -e
      n=$(git rev-list --count HEAD)
      echo "$n" > "build-$n.txt"
      git add . && git commit -qm "build $n" && git push -q origin HEAD
      printf '{"outcome": "built"}'
    output_format:
      type: object
      properties: { outcome: { type: string, enum: [built] } }
      required: [outcome]
`;

const PINNED = `name: pinned
description: Runs in place.
worktree: { enabled: false }
returns: { node: done, outcome: outcome }
nodes:
  - id: done
    bash: |
      printf '{"outcome": "built"}'
    output_format:
      type: object
      properties: { outcome: { type: string, enum: [built] } }
      required: [outcome]
`;

/** A read-only check; its body records what it saw and decides. */
const check = (body: string) => `name: check
description: Check the built commit.
mutates_checkout: false
returns: { node: look, outcome: outcome }
nodes:
  - id: look
    bash: |
      set -e
${body
  .trim()
  .split('\n')
  .map(line => `      ${line}`)
  .join('\n')}
    output_format:
      type: object
      properties: { outcome: { type: string, enum: [pass, return] } }
      required: [outcome]
`;

// Commits, publishes, and leaves one ask on its item.
/** Leaves one ask; `body` runs first. `ask-build` commits, `ask-look` is read-only. */
const leavesAsk = (name: string, readOnly: boolean, body: string) => `name: ${name}
description: Ask.
${readOnly ? 'mutates_checkout: false\n' : ''}returns: { node: commit, asks: asks }
nodes:
  - id: commit
    bash: |
      set -e
      ${body}
      printf '%s' '${JSON.stringify({
        summary: 'asked',
        asks: [
          {
            question: 'Keep going?',
            context: 'Half built.',
            options: [
              { id: 'go', does: 'Go on.', cost: 'Time.' },
              { id: 'stop', does: 'Stop.', cost: 'Work.' },
            ],
            recommendation: { option: 'go', why: 'It is half built.' },
            artifacts: [],
          },
        ],
      })}'
    output_format:
      type: object
      properties: { summary: { type: string } }
      required: [summary]
`;
const ASK_BUILD = leavesAsk(
  'ask-build',
  false,
  'echo asked > asked.txt && git add . && git commit -qm "asked" && git push -q origin HEAD'
);

/** A stage that records the branch and commit it starts on; `carry-on` then adds a commit. */
const stageAfterAsks = (name: string, readOnly: boolean, then = '') => `name: ${name}
description: Continue after the answers.
inputs:
  progress: {}
${readOnly ? 'mutates_checkout: false\n' : ''}nodes:
  - id: record
    bash: |
      set -e
      echo "$(git branch --show-current) $(git rev-parse HEAD)" > "$ROOT/${name}"
      ${then}
`;

/** The name the fixture registers its repository under. */
export const PROJECT = 'handoff';

export interface Fixture {
  root: string;
  repo: string;
  home: string;
  git: (...args: string[]) => string;
  cli: (cliRoute: CliRoute, args: string[]) => Promise<CommandOutput>;
  /**
   * `workflow run --workflow <workflow> --project <the repo> --no-follow <flags>`: records the
   * start and hands it off; `settle` runs it.
   */
  run: (workflow: string, ...flags: string[]) => Promise<CommandOutput>;
  /** Run every start handed off so far, and the starts their ends hand off. */
  settle: () => Promise<void>;
  /** Act on the home as another surface does; the database closes after `act`. */
  outside: (act: () => Promise<void>) => Promise<void>;
  rows: <T>(sql: string) => T[];
  bind: (name: string, ended: string, outcome: string, stage: string) => void;
  bindAsks: (name: string, asking: string, stage: string, inputs?: Record<string, unknown>) => void;
}

/** `track` is the calling file's `trackTempRoots()`, which removes the fixture after each test. */
export async function makeFixture(
  track: (root: string) => string,
  label: string,
  checkBody: string
): Promise<Fixture> {
  const root = track(realpathSync(mkdtempSync(join(tmpdir(), `archon-handoff-${label}-`))));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const origin = join(root, 'origin.git');
  mkdirSync(join(repo, '.archon', 'workflows'), { recursive: true });
  const git = (...args: string[]): string => {
    const result = Bun.spawnSync(['git', '-C', repo, ...args]);
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  git('init', '-q', '--initial-branch=main');
  Bun.spawnSync(['git', 'init', '-q', '--bare', origin]);
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('remote', 'add', 'origin', origin);
  writeFileSync(join(repo, '.archon', 'config.yaml'), 'worktree:\n  baseBranch: main\n');
  const workflows = join(repo, '.archon', 'workflows');
  writeFileSync(join(workflows, 'build.yaml'), BUILD);
  writeFileSync(join(workflows, 'check.yaml'), check(checkBody.replaceAll('$ROOT', root)));
  writeFileSync(
    join(workflows, 'land.yaml'),
    `name: land\ndescription: Record what landed.\nnodes:\n  - id: land\n    bash: echo "$(git branch --show-current) $(git rev-parse HEAD)" > "${root}/landed"\n`
  );
  writeFileSync(join(workflows, 'pinned.yaml'), PINNED);
  writeFileSync(join(workflows, 'ask-build.yaml'), ASK_BUILD);
  writeFileSync(join(workflows, 'ask-look.yaml'), leavesAsk('ask-look', true, 'true'));
  writeFileSync(
    join(workflows, 'carry-on.yaml'),
    stageAfterAsks(
      'carry-on',
      false,
      'echo on > on.txt && git add . && git commit -qm "carry on"'
    ).replaceAll('$ROOT', root)
  );
  writeFileSync(
    join(workflows, 'look-again.yaml'),
    stageAfterAsks('look-again', true).replaceAll('$ROOT', root)
  );
  git('add', '.');
  git('commit', '-qm', 'fixture');
  git('push', '-q', 'origin', 'main');

  // A suite run inside a workflow node inherits its run identity; no command here may act
  // as that node.
  const env = {
    WORKFLOW_ID: '',
    ARCHON_NODE_EXECUTION: '',
    ARCHON_TRIGGER_HOST: '',
    DATABASE_URL: '',
    ARCHON_HOME: home,
    // A runner may have no USER to name the operator by.
    ARCHON_USER_ID: 'checkout-handoff',
  };
  const cli = (cliRoute: CliRoute, args: string[]) => runRoute(env, repo, cliRoute, args);
  // `workflow run` starts only in a registered project.
  const added = await captureWorkflowCommand(
    home,
    async host => {
      const registered = await registerLocalProject(host.records.codebases, {
        path: repo,
        name: PROJECT,
      });
      if (registered.status !== 'registered') throw new Error('project add refused');
    },
    env
  );
  if (added.status !== 0) throw new Error(added.output);
  const run = (workflow: string, ...flags: string[]) =>
    cli(route.run, [
      ...['workflow', 'run', '--workflow', workflow, '--project', PROJECT, '--no-follow'],
      ...flags,
    ]);
  const whoami = await cli(route.trigger, ['trigger', 'whoami']);
  if (whoami.exitCode !== 0) throw new Error(whoami.stderr);
  const { runAsUserId } = JSON.parse(whoami.stdout) as { runAsUserId: string };
  const rows = <T>(sql: string): T[] => {
    const path = join(home, 'archon.db');
    if (!existsSync(path)) return [];
    const database = new Database(path, { readonly: true });
    try {
      database.run('PRAGMA busy_timeout = 5000');
      return database.query<T, []>(sql).all();
    } finally {
      database.close();
    }
  };
  const bindFile = (name: string, stage: string, on: Record<string, unknown>): void => {
    mkdirSync(join(home, 'triggers'), { recursive: true });
    writeFileSync(
      join(home, 'triggers', `${name}.json`),
      JSON.stringify({
        version: 1,
        sourceInstanceId: name,
        binding: {
          bindingId: name,
          bindingRevision: null,
          hostId: 'factory-host',
          runAsUserId,
          resource: stage,
          overlap: 'queue',
          launch: { cwd: repo, workflowName: stage, inputs: {}, isolation: { kind: 'default' } },
        },
        on,
      })
    );
  };
  const bind = (name: string, ended: string, outcome: string, stage: string): void =>
    bindFile(name, stage, { runEnded: { workflowName: ended, outcome, checkout: 'ended-run' } });
  const bindAsks = (
    name: string,
    asking: string,
    stage: string,
    inputs?: Record<string, unknown>
  ): void =>
    bindFile(name, stage, {
      asksSettled: {
        workflowName: asking,
        settled: 'answered',
        checkout: 'asking-run',
        ...(inputs ? { inputs } : {}),
      },
    });
  return {
    root,
    repo,
    home,
    git,
    cli,
    run,
    // A start that fails is a case these tests read, so no exit code is asserted here.
    settle: async () => {
      await settle(env, repo);
    },
    outside: async act => {
      const done = await captureCommand(env, act);
      expect(done.status, done.stderr).toBe(0);
    },
    rows,
    bind,
    bindAsks,
  };
}

/** The build, check, build loop: three bindings, and `land` once a check passes. */
export function bindLoop(fixture: Fixture): void {
  fixture.bind('check-after-build', 'build', 'built', 'check');
  fixture.bind('build-after-return', 'check', 'return', 'build');
  fixture.bind('land-after-pass', 'check', 'pass', 'land');
}

export interface RunRow {
  id: string;
  workflow_name: string;
  status: string;
  working_path: string | null;
  metadata: string;
}

export const runs = (fixture: Fixture): RunRow[] =>
  fixture.rows<RunRow>(
    'SELECT id, workflow_name, status, working_path, metadata FROM remote_agent_workflow_runs ORDER BY started_at, rowid'
  );

/** Run what was handed off, then the runs, after asserting there are `count` and each ended. */
export async function settledRuns(fixture: Fixture, count: number): Promise<RunRow[]> {
  await fixture.settle();
  const found = runs(fixture);
  expect(found.map(run => ['completed', 'failed'].includes(run.status))).toEqual(
    Array<boolean>(count).fill(true)
  );
  return found;
}

export const metadata = (run: RunRow | undefined): Record<string, unknown> =>
  JSON.parse(run?.metadata ?? '{}') as Record<string, unknown>;

export async function startBuild(fixture: Fixture): Promise<void> {
  const started = await fixture.run('build', '--item', 'issue-1');
  if (started.exitCode !== 0) throw new Error(started.stderr || started.stdout);
}

export interface Receipt {
  sourceInstanceId: string;
  outcome: string;
  reason: string | null;
}

/** `trigger list`'s receipts, newest first, without the ones `workflow run` wrote. */
export async function boundReceipts(fixture: Fixture): Promise<Receipt[]> {
  const listed = await fixture.cli(route.trigger, ['trigger', 'list']);
  return (JSON.parse(listed.stdout) as Receipt[]).filter(
    receipt => receipt.sourceInstanceId !== OPERATOR_START_SOURCE_ACTOR
  );
}

/** Answer the one open ask with its recommendation; returns what the answer printed. */
export async function answerTheAsk(fixture: Fixture): Promise<string> {
  const listed = await fixture.cli(route.attention, ['workflow', 'attention', '--all', '--json']);
  const ask = (JSON.parse(listed.stdout) as { items: { kind: string; ref: string }[] }).items.find(
    item => item.kind === 'attention'
  );
  if (ask === undefined) throw new Error(`No open ask: ${listed.stdout}`);
  const answered = await fixture.cli(route.answer, [
    ...['workflow', 'answer', '--ref', ask.ref, '--recommended'],
  ]);
  if (answered.exitCode !== 0) throw new Error(answered.stderr || answered.stdout);
  return answered.stdout;
}

export async function startAskBuild(fixture: Fixture): Promise<RunRow> {
  const started = await fixture.run('ask-build', '--item', 'issue-1');
  if (started.exitCode !== 0) throw new Error(started.stderr || started.stdout);
  const [asking] = await settledRuns(fixture, 1);
  if (asking === undefined) throw new Error('No asking run');
  return asking;
}

// A pack whose `host` stage ends waiting for checks at its head, then clears once woken.
export const HOST_PACK = `bindings:
  checks-done:
    workflow: host
    resource: host
    overlap: queue
    event: { kind: check.changed }
    wake: { workflow: host, wait: checks, about: check.revision, checkout: waiting-run }
    inputs:
      land_on: { input: land_on }
      answers: { item: answers }
`;
export const BUILD_FOR = `name: build-for
description: Add a commit for a base.
inputs:
  land_on: { required: true }
returns: { node: commit, outcome: outcome }
nodes:
  - id: commit
    bash: |
      set -e
      echo built > built.txt && git add . && git commit -qm "built" && git push -q origin HEAD
      printf '{"outcome": "built"}'
    output_format:
      type: object
      properties: { outcome: { type: string, enum: [built] } }
      required: [outcome]
`;
export const host = (root: string) => `name: host
description: Wait for the checks at the head once, then clear.
inputs:
  land_on: { required: true }
  answers: {}
returns: { node: read, outcome: verdict, waits: waits }
nodes:
  - id: read
    bash: |
      set -e
      if [ -f "${root}/hosted" ]; then printf '{"verdict": "clear", "waits": []}'; exit 0; fi
      touch "${root}/hosted"
      printf '{"verdict": "waiting", "waits": [{"event": "checks", "about": "%s", "within_minutes": 60}]}' "$(git rev-parse HEAD)"
    output_format:
      type: object
      properties: { verdict: { type: string, enum: [clear, waiting] } }
      required: [verdict]
`;

/** Replace the `on` of a trigger file the fixture wrote. */
export function writeTrigger(fixture: Fixture, name: string, on: Record<string, unknown>): void {
  const sample = JSON.parse(
    readFileSync(join(fixture.home, 'triggers', `${name}.json`), 'utf8')
  ) as Record<string, unknown>;
  writeFileSync(join(fixture.home, 'triggers', `${name}.json`), JSON.stringify({ ...sample, on }));
}

/**
 * Accept a completed check at `commit` through the store every surface shares
 * (`createWorkflowStore().acceptStartReceipt`), with the binding the GitHub source plugin
 * makes of a pack's `checks-done` wake; `landOn` is the input its `land_on` reads.
 */
export async function acceptWake(
  fixture: Fixture,
  commit: string,
  landOn = 'land_on'
): Promise<void> {
  const file = JSON.parse(
    readFileSync(join(fixture.home, 'triggers', 'host-after-build.json'), 'utf8')
  ) as { binding: { runAsUserId: string } };
  const acceptance: Parameters<ReturnType<typeof WorkflowStoreFactory>['acceptStartReceipt']>[0] = {
    receipt: {
      id: crypto.randomUUID(),
      sourceInstanceId: 'github',
      deliveryId: `check:${commit}:${landOn}`,
      contentDigest: commit,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
    },
    outcome: 'matched',
    bindings: [
      {
        bindingId: 'checks-done',
        bindingRevision: 'rev-1',
        hostId: 'factory-host',
        runAsUserId: file.binding.runAsUserId,
        resource: 'host',
        overlap: 'queue',
        launch: {
          cwd: fixture.repo,
          workflowName: 'host',
          inputs: {},
          isolation: { kind: 'default' },
        },
        eventInputs: {},
        wake: {
          workflowName: 'host',
          wait: 'checks',
          about: commit,
          inputs: { land_on: { input: landOn }, answers: { item: 'answers' } },
          checkout: 'waiting-run',
        },
      },
    ],
  };
  // As the server does at start: the wake's input check loads config and discovers workflows.
  await fixture.outside(async () => {
    const { setPlatformPolicies } = await import('@archon/core/platforms/registry');
    const { defaultPlatformPolicies } = await import('@archon/adapters/platform-policies');
    const { createWorkflowStore } = await import('@archon/core/workflows/store-adapter');
    setPlatformPolicies(defaultPlatformPolicies);
    await createWorkflowStore().acceptStartReceipt(acceptance);
  });
}

/**
 * Answer the open ask through the store every surface shares, as the server does for an
 * answer on a host it does not serve: the start is written, and nothing prepares it.
 */
export async function answerElsewhere(fixture: Fixture): Promise<void> {
  const listed = await fixture.cli(route.attention, ['workflow', 'attention', '--all', '--json']);
  const refs = (JSON.parse(listed.stdout) as { items: { ref: string }[] }).items.map(i => i.ref);
  await fixture.outside(async () => {
    const { createWorkflowStore } = await import('@archon/core/workflows/store-adapter');
    const { attentionQueueSource } = await import('@archon/core/operations/attention-queue');
    const { answerAttentionItem } = await import('@archon/core/operations/attention-items');
    const notUsed = async (): Promise<never> => {
      throw new Error('not used for an ask');
    };
    const deps = {
      queue: attentionQueueSource(createWorkflowStore(), {
        findLatestByCodebaseAndWorkingPath: async () => null,
        listActive: async () => [],
      }),
      operations: {
        answerWorkflow: notUsed,
        respondToWorkflow: notUsed,
        assertRunActionAllowed: async () => undefined,
      },
    };
    for (const ref of refs)
      await answerAttentionItem(
        deps,
        ref,
        { recommended: true },
        { kind: 'operator', declared: 'reviewer' },
        'api'
      );
  });
}

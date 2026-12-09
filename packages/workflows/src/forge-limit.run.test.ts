// @archon-test-isolated
/**
 * A script or bash node that fails on a forge call refused as `rate_limited` pauses the run
 * on the provider-limit wait instead of failing it. A stub stands in for `archon forge`: it
 * answers from a plan file and appends the audit row the real host persists, stamped with
 * the calling attempt it reads from `ARCHON_NODE_EXECUTION`. The store serves those rows as
 * the run's `integration_operation` events.
 */
import { makeDeps, makePlatform, makeProvider } from './child-runs/test-utils';
import { settlingProvider } from './test-settling-provider';
import { InMemoryStore } from './child-runs/test-store';
import { providerRegistry } from '@archon/providers';
import { afterEach, beforeEach, expect, mock, test, type Mock } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { executeWorkflow } from './executor';
import { discoverWorkflows } from './workflow-discovery';
import { RATE_LIMIT_PAUSE_DELAY_MS } from './executor-shared';
import type { IWorkflowPlatform, WorkflowConfig, WorkflowDeps } from './deps';

let cwd: string;
const originalArchonHome = process.env.ARCHON_HOME;
const originalCli = process.env.ARCHON_CLI_COMMAND;

beforeEach(async () => {
  cwd = join(tmpdir(), `forge-limit-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(join(cwd, '.archon', 'workflows'), { recursive: true });
  process.env.ARCHON_HOME = join(cwd, 'home');
  const host = join(cwd, 'host.ts');
  await writeFile(
    host,
    `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const op = process.argv[3];
const plan = JSON.parse(readFileSync(${JSON.stringify(join(cwd, 'plan.json'))}, 'utf8'));
const response = plan[op].shift();
writeFileSync(${JSON.stringify(join(cwd, 'plan.json'))}, JSON.stringify(plan));
const node = JSON.parse(process.env.ARCHON_NODE_EXECUTION || 'null');
appendFileSync(${JSON.stringify(join(cwd, 'audit.jsonl'))}, JSON.stringify({
  runId: process.env.WORKFLOW_ID,
  stepName: node?.path,
  data: { integration: 'forge', attemptId: node?.attempt?.id, operationId: response.operationId,
    operation: op, target: null, plugin: null, result: response, retries: 0, durationMs: 1 },
}) + '\\n');
process.stdout.write(JSON.stringify(response));
process.exitCode = response.ok ? 0 : 1;
`
  );
  process.env.ARCHON_CLI_COMMAND = JSON.stringify([process.execPath, '--no-env-file', host]);
});

afterEach(async () => {
  await removeTempTree(cwd);
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
  if (originalCli === undefined) delete process.env.ARCHON_CLI_COMMAND;
  else process.env.ARCHON_CLI_COMMAND = originalCli;
});

const repo = { host: 'forge.example', path: 'o/r' };
const pr = { repo, number: 7 };
const RETRY_AT = '2099-01-01T00:00:00.000Z';

function limited(retryAt?: string): Record<string, unknown> {
  return {
    operationId: 'op-read',
    ok: false,
    error: {
      kind: 'rate_limited',
      message: 'limited',
      status: 403,
      ...(retryAt ? { retryAt } : {}),
    },
  };
}
function mergeFailed(
  outcome: 'refused' | 'outcome_unknown',
  kind = 'rate_limited'
): Record<string, unknown> {
  return {
    operationId: 'op-merge',
    ok: false,
    error: { kind, message: 'limited', retryAt: RETRY_AT },
    mutation: { op: 'pr.merge', target: pr, outcome },
  };
}

/** A store whose `integration_operation` events are the rows the stub host appended. */
class AuditedStore extends InMemoryStore {
  private synced = 0;
  constructor(private readonly auditFile: string) {
    super();
    const read = this.listEventsForRuns;
    this.listEventsForRuns = async (ids, types) => {
      const lines = (await readFile(this.auditFile, 'utf8').catch(() => ''))
        .split('\n')
        .filter(Boolean);
      for (const line of lines.slice(this.synced)) {
        const row = JSON.parse(line) as {
          runId: string;
          stepName?: string;
          data: Record<string, unknown>;
        };
        await this.createWorkflowEvent({
          workflow_run_id: row.runId,
          event_type: 'integration_operation',
          ...(row.stepName ? { step_name: row.stepName } : {}),
          data: row.data,
        });
      }
      this.synced = lines.length;
      return read(ids, types);
    };
  }
}

async function run(
  yaml: string,
  plan: Record<string, unknown[]>,
  config: Partial<WorkflowConfig> = {},
  agentResult?: Record<string, unknown>
): Promise<{ store: AuditedStore; success: boolean; messages: string[] }> {
  await writeFile(join(cwd, 'plan.json'), JSON.stringify(plan));
  await writeFile(join(cwd, '.archon', 'workflows', 'limited.yaml'), yaml);
  const { workflows, errors } = await discoverWorkflows(cwd, {
    providers: providerRegistry,
    loadDefaults: false,
  });
  const workflow = workflows.find(found => found.workflow.name === 'limited')?.workflow;
  if (!workflow) throw new Error(`limited not discovered: ${JSON.stringify(errors)}`);
  const store = new AuditedStore(join(cwd, 'audit.jsonl'));
  const platform = makePlatform();
  const deps = makeDeps(store);
  const loadConfig = deps.loadConfig;
  deps.loadConfig = async (...args) => ({ ...(await loadConfig(...args)), ...config });
  if (agentResult)
    deps.getAgentProvider = mock(() =>
      settlingProvider({
        ...makeProvider(),
        sendQuery: function* () {
          yield agentResult;
        },
      })
    ) as unknown as WorkflowDeps['getAgentProvider'];
  const result = await executeWorkflow(
    deps,
    platform,
    'conv-plat',
    cwd,
    workflow,
    'goal',
    { conversationId: 'conv-db' },
    { baseBranch: 'main' }
  );
  const messages = (platform.sendMessage as Mock<IWorkflowPlatform['sendMessage']>).mock.calls.map(
    ([, message]) => message
  );
  return { store, success: result.success, messages };
}

function finalRun(store: InMemoryStore) {
  const runs = [...store.runs.values()];
  expect(runs).toHaveLength(1);
  return runs[0];
}

const scriptRead = `name: limited
description: a script reads the forge
nodes:
  - id: read
    runtime: bun
    script: |
      import { forge } from 'archon:script';
      forge('pr.view', { ref: ${JSON.stringify(pr)} });
`;

test('a script node whose forge read is rate limited pauses until the reported reset', async () => {
  const { store, messages } = await run(scriptRead, { 'pr.view': [limited(RETRY_AT)] });
  // The conversation is told it waits on the forge, and until when.
  const notice = messages.find(message => message.includes(RETRY_AT));
  expect(notice).toContain('forge');
  expect(notice).not.toContain('provider');
  const paused = finalRun(store);
  expect(paused.status).toBe('paused');
  expect(paused.metadata.wait).toEqual(
    expect.objectContaining({ kind: 'quota', source: 'forge', nodeId: 'read', resumeAt: RETRY_AT })
  );
});

test('without a reported reset the forge limit waits the provider-limit backoff', async () => {
  const before = Date.now();
  const { store } = await run(scriptRead, { 'pr.view': [limited()] });
  const wait = finalRun(store).metadata.wait as { kind: string; resumeAt: string };
  expect(wait.kind).toBe('quota');
  const resumeAt = Date.parse(wait.resumeAt);
  expect(resumeAt).toBeGreaterThanOrEqual(before + RATE_LIMIT_PAUSE_DELAY_MS / 2);
  expect(resumeAt).toBeLessThanOrEqual(Date.now() + (RATE_LIMIT_PAUSE_DELAY_MS * 3) / 2);
});

const bashMerge = `name: limited
description: a bash node merges
nodes:
  - id: land
    bash: archon forge pr.merge --json --data '{}'
`;

test('a bash node whose merge the forge refused as rate limited pauses', async () => {
  const { store } = await run(bashMerge, { 'pr.merge': [mergeFailed('refused')] });
  const paused = finalRun(store);
  expect(paused.status).toBe('paused');
  expect(paused.metadata.wait).toEqual(
    expect.objectContaining({ kind: 'quota', source: 'forge', nodeId: 'land', resumeAt: RETRY_AT })
  );
});

test.each([
  ['a rate-limited merge whose outcome is unknown', mergeFailed('outcome_unknown')],
  ['a merge refused for want of access', mergeFailed('refused', 'authorization')],
])('%s fails the run', async (_label, answer) => {
  const { store, success } = await run(bashMerge, { 'pr.merge': [answer] });
  expect(success).toBe(false);
  expect(finalRun(store).status).toBe('failed');
});

const replied = {
  operationId: 'op-reply',
  ok: true,
  result: {
    op: 'pr.thread.reply',
    value: {
      target: pr,
      outcome: 'applied',
      changed: true,
      thread: 't1',
      comment: { ref: pr, id: 'c1', url: 'https://forge.example/c1', bodyDigest: 'd' },
    },
  },
};
const reply = "archon forge pr.thread.reply --json --data '{}'";
const merge = "archon forge pr.merge --json --data '{}'";

test.each([
  [
    'the limited node itself',
    `nodes:
  - id: land
    bash: ${reply} && ${merge}
`,
  ],
  [
    'a failed all_done dependent',
    `nodes:
  - id: land
    bash: ${merge}
  - id: answer
    depends_on: [land]
    trigger_rule: all_done
    bash: ${reply} && exit 1
`,
  ],
  [
    'a completed node earlier in the same loop round',
    `nodes:
  - id: group
    loop_group:
      max_iterations: 2
      until: 'false'
      nodes:
        - id: answer
          bash: ${reply}
        - id: land
          depends_on: [answer]
          bash: ${merge}
`,
  ],
  [
    'a completed always_run node',
    `nodes:
  - id: answer
    always_run: true
    bash: ${reply}
  - id: land
    depends_on: [answer]
    bash: ${merge}
`,
  ],
])(
  'a forge limit fails the run when a write %s made would be sent again',
  async (_label, nodes) => {
    const yaml = `name: limited\ndescription: a write before a forge limit\n${nodes}`;
    const { store } = await run(yaml, {
      'pr.thread.reply': [replied],
      'pr.merge': [mergeFailed('refused')],
    });
    expect(finalRun(store).status).toBe('failed');
    expect(store.events).toContainEqual(
      expect.objectContaining({
        event_type: 'quota_resume_skipped',
        data: { reason: 'forge_write_would_repeat' },
      })
    );
    // The reply was sent once, and nothing will send it again.
    const audit = await readFile(join(cwd, 'audit.jsonl'), 'utf8');
    expect(audit.match(/"operation":"pr\.thread\.reply"/g)).toHaveLength(1);
    expect(audit.match(/"operation":"pr\.merge"/g)).toHaveLength(1);
  }
);

// A provider reset later than the forge's: the deadline the wait would pick is the provider's.
const providerLimited = {
  type: 'result',
  isError: true,
  failure: {
    class: 'quota_exhausted',
    evidence: 'session limit',
    resetAt: '2099-06-01T00:00:00.000Z',
  },
};

test.each([
  [
    'beside an earlier write in the loop round',
    `  - id: group
    loop_group:
      max_iterations: 2
      until: 'false'
      nodes:
        - id: answer
          bash: ${reply}
        - id: land
          depends_on: [answer]
          bash: ${merge}
        - id: think
          prompt: think
`,
  ],
  [
    'in a loop round with no earlier write',
    `  - id: group
    loop_group:
      max_iterations: 2
      until: 'false'
      nodes:
        - id: land
          bash: ${merge}
        - id: think
          prompt: think
`,
  ],
  [
    'at the top level with no earlier write',
    `  - id: land
    bash: ${merge}
  - id: think
    prompt: think
`,
  ],
])('a forge limit and a provider limit failing together fail the run %s', async (_label, nodes) => {
  const yaml = `name: limited\ndescription: a forge and a provider limit\nnodes:\n${nodes}`;
  const { store } = await run(
    yaml,
    { 'pr.thread.reply': [replied], 'pr.merge': [mergeFailed('refused')] },
    {},
    providerLimited
  );
  // As before forge limits paused runs: no wait, so no wake sends anything again.
  const failed = finalRun(store);
  expect(failed.status).toBe('failed');
  expect(failed.metadata.wait).toBeUndefined();
  const audit = await readFile(join(cwd, 'audit.jsonl'), 'utf8');
  expect(audit.match(/"operation":"pr\.merge"/g)).toHaveLength(1);
  expect((audit.match(/"operation":"pr\.thread\.reply"/g) ?? []).length).toBeLessThanOrEqual(1);
});

test('autoResumeOnQuotaReset: false fails the run on a forge limit', async () => {
  const { store } = await run(
    scriptRead,
    { 'pr.view': [limited(RETRY_AT)] },
    { workflows: { autoResumeOnQuotaReset: false } }
  );
  expect(finalRun(store).status).toBe('failed');
  expect(store.events).toContainEqual(
    expect.objectContaining({
      event_type: 'quota_resume_skipped',
      step_name: 'read',
      data: { reason: 'disabled' },
    })
  );
});

test('a script that handles the forge refusal is not overridden', async () => {
  const yaml = `name: limited
description: a script that handles the refusal
nodes:
  - id: read
    runtime: bun
    script: |
      import { forge, ForgeError } from 'archon:script';
      try { forge('pr.view', { ref: ${JSON.stringify(pr)} }); }
      catch (error) { if (!(error instanceof ForgeError) || error.retryAt !== '${RETRY_AT}') throw error; }
`;
  // Its only forge call was refused, and it caught that and completed: no wait.
  const { store } = await run(yaml, { 'pr.view': [limited(RETRY_AT)] });
  expect(finalRun(store).status).toBe('completed');
  expect(finalRun(store).metadata.wait).toBeUndefined();
});

test('a script in a loop group pauses the run on its forge limit', async () => {
  const yaml = `name: limited
description: a loop group whose body reads the forge
nodes:
  - id: group
    loop_group:
      max_iterations: 2
      until: 'false'
      nodes:
        - id: read
          runtime: bun
          script: |
            import { forge } from 'archon:script';
            forge('pr.view', { ref: ${JSON.stringify(pr)} });
`;
  const { store } = await run(yaml, { 'pr.view': [limited(RETRY_AT)] });
  const paused = finalRun(store);
  expect(paused.status).toBe('paused');
  expect(paused.metadata.wait).toEqual(
    expect.objectContaining({ kind: 'quota', source: 'forge', nodeId: 'group', resumeAt: RETRY_AT })
  );
});

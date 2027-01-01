/** What a fixture's `outputs` and `returns` accept, refuse and report. */
import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileAsync } from '@archon/git';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { WorkflowConfig } from './deps';
import { simulateWorkflow, type DryRunResult, type DryRunTraceEntry } from './dry-run';
import { fixtureOutputsFailure } from './fixture-expectations';
import {
  fixtureDeclarationSchema,
  formatFixtureReport,
  runFixtures,
  type FixtureReport,
} from './fixture-runner';
import { expandWorkflowIncludes } from './include-expander';
import { resolveWorkflow } from './graph-plan';
import { parseWorkflow } from './loader';
import type { JsonValue } from './output-ref';
import { makeTestWorkflow } from './test-utils';
import { DEFAULT_WORKFLOW_SOURCE_CONFIG, liveSourceRoots } from './workflow-source';

const trackTempRoot = trackTempRoots();

/** `check` ends `withheld`; `script` decides what it returns beside that. */
function withheldWorkflow(script: string): string {
  return Bun.YAML.stringify({
    name: 'withheld-wf',
    description: 'Withholds an answer without proof',
    returns: { node: 'check', outcome: 'verdict' },
    nodes: [
      { id: 'ask', prompt: 'Answer with a quote' },
      {
        id: 'check',
        depends_on: ['ask'],
        script,
        runtime: 'bun',
        output_format: {
          type: 'object',
          properties: {
            verdict: { type: 'string', enum: ['accepted', 'withheld'] },
            answer: { type: 'string' },
          },
          required: ['verdict', 'answer'],
        },
      },
    ],
  });
}

const returning = (answer: string): string =>
  `console.log(JSON.stringify({ verdict: 'withheld', answer: ${answer} }))`;

/** Run each fixture against one workflow, its unstubbed code executed. */
async function runWithheld(
  script: string,
  fixtures: Record<string, object>,
  config?: WorkflowConfig
): Promise<FixtureReport> {
  const cwd = trackTempRoot(mkdtempSync(join(tmpdir(), 'fixture-outputs-')));
  const folder = join(cwd, '.archon', 'workflows', 'pack');
  mkdirSync(join(folder, 'fixtures'), { recursive: true });
  const yaml = withheldWorkflow(script);
  writeFileSync(join(folder, 'withheld-wf.yaml'), yaml);
  for (const [name, fixture] of Object.entries(fixtures)) {
    writeFileSync(
      join(folder, 'fixtures', `${name}.stubs.yaml`),
      Bun.YAML.stringify({ ask: 'Refused answer', fixture, 'exec-code': true })
    );
  }
  const identity = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@test'];
  await execFileAsync('git', ['init', '-q'], { cwd });
  await execFileAsync('git', [...identity, 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd });
  const parsed = parseWorkflow(yaml, 'withheld-wf.yaml');
  if (!parsed.workflow) throw new Error(parsed.error.error);
  const { workflows } = expandWorkflowIncludes(new Map([['withheld-wf', parsed.workflow]]));
  const workflow = workflows.get('withheld-wf');
  if (!workflow) throw new Error('the workflow did not expand');
  return runFixtures({
    cwd,
    workflows: [{ workflow, source: 'project' }],
    sourceConfig: DEFAULT_WORKFLOW_SOURCE_CONFIG,
    sourceRoots: {
      ...liveSourceRoots(cwd, DEFAULT_WORKFLOW_SOURCE_CONFIG),
      globalWorkflows: join(cwd, '.empty', 'global-workflows'),
      bundledWorkflows: join(cwd, '.empty', 'bundled-workflows'),
    },
    ...(config ? { config } : {}),
  });
}

describe('a script that ends withheld', () => {
  const fixtures = {
    outcome: { authored: 'withheld' },
    outputs: { authored: 'withheld', outputs: { check: { answer: '' } } },
    returns: { returns: { answer: '' } },
  };

  it('fails the fixture when it hands the refused answer on', async () => {
    const report = await runWithheld(returning("'Refused answer'"), fixtures);
    const [outcome, outputs, returns] = report.results;
    // Without the new keys the mistake passes, which is why they exist.
    expect(outcome?.pass).toBe(true);
    for (const result of [outputs, returns]) {
      expect(result?.pass).toBe(false);
      expect(result?.failureReason).toContain(
        `node 'check' output.answer: expected "", got "Refused answer"`
      );
    }
    expect(formatFixtureReport(report)).toContain('got "Refused answer"');
  });

  it('passes the fixture when it returns no answer', async () => {
    const report = await runWithheld(returning("''"), fixtures);
    expect(report).toMatchObject({ passed: 3, failed: 0 });
  });

  it('masks a protected project value in the report', async () => {
    const secret = 'synthetic-protected\n"value"-8727';
    const report = await runWithheld(
      // The answer is itself JSON, so the message encodes the secret a second time.
      returning('JSON.stringify([process.env.PROJECT_VALUE])'),
      { outputs: { outputs: { check: { answer: '' } } } },
      {
        assistant: 'claude',
        assistants: { claude: {}, codex: {} },
        commands: {},
        envVars: { PROJECT_VALUE: secret },
        protectedEnvKeys: ['PROJECT_VALUE'],
      }
    );
    expect(report.results[0]?.failureReason).toContain('[REDACTED]');
    for (const text of [formatFixtureReport(report), JSON.stringify(report)]) {
      expect(text).not.toContain('synthetic-protected');
      expect(text).not.toContain('value\\');
    }
  });
});

const entry = (part: Partial<DryRunTraceEntry>): DryRunTraceEntry =>
  ({ nodeId: 'n', nodeType: 'script', state: 'completed', ...part }) as DryRunTraceEntry;

function failure(
  trace: DryRunTraceEntry[],
  declaration: { outputs?: Record<string, JsonValue>; returns?: JsonValue },
  {
    computed,
    returnsNode,
    outcome = 'completed',
  }: Partial<{
    /** What the code of node `n` returned; absent when none ran. */
    computed: JsonValue;
    returnsNode: string;
    outcome: DryRunResult['outcome'];
  }> = {}
): string | undefined {
  const result: DryRunResult = {
    workflow: 'w',
    outcome,
    declaresOutcome: false,
    authoredOutcome: null,
    completedOutcome: null,
    trace,
    missingStubs: [],
    toleratedMissingStubs: [],
    unusedStubs: [],
    notices: [],
    fires: [],
  };
  return fixtureOutputsFailure(
    { result, computed: new Map(computed === undefined ? [] : [['n', computed]]) },
    fixtureDeclarationSchema.parse(declaration),
    returnsNode,
    []
  );
}

describe('an output no code computed', () => {
  it.each<[string, DryRunTraceEntry[], string]>([
    ['a node the walk never reached', [], 'did not reach'],
    [
      'a skipped node',
      [entry({ state: 'skipped', reason: 'when: is false', cause: { kind: 'timeout' } })],
      'skipped (when: is false)',
    ],
    ['a failed node', [entry({ state: 'failed', reason: 'exit 1' })], 'it failed'],
    ['a waiting node', [entry({ state: 'paused', reason: 'waits' })], 'waiting'],
    ['a stub', [entry({ state: 'stubbed', output: 'same' })], 'is a stub'],
    [
      'a loop group',
      [entry({ nodeType: 'loop_group', output: 'same' })],
      'Check the node in its body',
    ],
  ])('refuses %s, also when the expected value is the same', (_name, trace, reason) => {
    const refused = failure(trace, { outputs: { n: 'same' } });
    expect(refused).toContain("node 'n'");
    expect(refused).toContain(reason);
    expect(failure(trace, { returns: 'same' }, { returnsNode: 'n' })).toContain(reason);
  });

  it('refuses a node that failed after its code ran', () => {
    const trace = [entry({}), entry({ state: 'failed', reason: 'not published' })];
    expect(failure(trace, { outputs: { n: 'same' } }, { computed: 'same' })).toContain('it failed');
  });

  it("refuses the workflow's result when there is none", () => {
    const trace = [entry({})];
    const computed = 'same';
    expect(failure(trace, { returns: 'same' }, { computed, returnsNode: 'n' })).toBeUndefined();
    expect(failure(trace, { returns: 'same' }, { computed })).toContain("declares no 'returns'");
    expect(
      failure(trace, { returns: 'same' }, { computed, returnsNode: 'n', outcome: 'paused' })
    ).toContain('ended paused');
  });
});

describe('comparing an output', () => {
  const compare = (expected: JsonValue, computed: JsonValue): string | undefined =>
    failure([entry({})], { outputs: { n: expected } }, { computed });

  it.each<[string, JsonValue, JsonValue]>([
    ['only the named keys, at any depth', { a: { b: 1 } }, { a: { b: 1, c: 2 }, d: 3 }],
    ['an equal list', [1, { a: 2 }], [1, { a: 2 }]],
    ['null', null, null],
    ['an empty mapping', {}, {}],
    ['line endings of either kind', 'one\ntwo', 'one\r\ntwo'],
  ])('accepts %s', (_name, expected, computed) => {
    expect(compare(expected, computed)).toBeUndefined();
  });

  it.each<[string, JsonValue, JsonValue, string]>([
    ['a nested value', { a: { b: 1 } }, { a: { b: 2 } }, 'output.a.b: expected 1, got 2'],
    ['a missing key', { a: '' }, { b: '' }, 'output.a: expected "", but the field is missing'],
    ['null where a text is expected', { a: '' }, { a: null }, 'expected "", got null'],
    ['a list with more in it', [1], [1, 2], 'expected [1], got [1,2]'],
    ['a list item with more in it', [{ a: 1 }], [{ a: 1, b: 2 }], 'got [{"a":1,"b":2}]'],
    ['a filled mapping against an empty one', {}, { a: 1 }, 'expected {}, got {"a":1}'],
    ['a text that holds JSON', { a: 1 }, '{"a":1}', 'output: expected {"a":1}, got "{'],
  ])('reports %s', (_name, expected, computed, difference) => {
    expect(compare(expected, computed)).toContain(difference);
  });

  it('reads what the last round of a loop returned', async () => {
    const { computed } = await simulateWorkflow({
      workflow: resolveWorkflow(
        makeTestWorkflow({
          name: 'rounds',
          nodes: [
            {
              id: 'rounds',
              loop_group: {
                max_iterations: 2,
                on_exhausted: 'complete',
                until_bash: 'false',
                nodes: [
                  { id: 'count', bash: 'echo x >> "$STATE_DIR/n"; grep -c x "$STATE_DIR/n"' },
                ],
              },
            },
          ],
        })
      ),
      userMessage: '',
      cwd: process.cwd(),
      execCode: true,
    });
    expect([...computed]).toEqual([['count', '2']]);
  });

  it('says so when the two sides differ only in a masked part', () => {
    expect(compare('https://a.test/?q=1', 'https://a.test/?q=2')).toContain('masked part');
  });
});

// @archon-test-windows
import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { WorkflowWithSource } from '@archon/workflows/schemas/workflow';
import { makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import {
  BindingMissingInputsError,
  resolveBindingInputs,
  selectStartedWorkflow,
  startedWorkflowInputProblems,
} from './binding-workflow';
import { onBindingCheck } from './on-binding-checks';
import { missingInputsText, WorkflowInputContractError } from '@archon/workflows/workflow-inputs';

const track = trackTempRoots();

const SOURCE = '/srv/pack-source';
const entry = (name: string, source: 'project' | 'global' | 'bundled') =>
  makeTestWorkflowWithSource({ name, nodes: [{ id: 'one', bash: 'echo one' }] }, source);
const found = (...workflows: WorkflowWithSource[]) => ({ workflows, errors: [] });

describe('selectStartedWorkflow', () => {
  test('with a workflow source, its own workflow is started', () => {
    const own = entry('build', 'project');
    expect(
      selectStartedWorkflow({ workflowName: 'build', discoveryCwd: SOURCE }, found(own))
    ).toEqual({
      workflow: own.workflow,
    });
  });

  test.each(['global', 'bundled'] as const)(
    'with a workflow source, a %s copy of the name is refused, naming where it looked',
    scope => {
      const started = selectStartedWorkflow(
        { workflowName: 'build', discoveryCwd: SOURCE },
        found(entry('build', scope))
      );
      if (!('refused' in started)) throw new Error('expected a refusal');
      expect(started.refused).toContain(join(SOURCE, '.archon', 'workflows'));
      expect(started.refused).toContain(scope);
    }
  );

  test('with a workflow source, a name in no scope is refused, naming where it looked', () => {
    const started = selectStartedWorkflow({ workflowName: 'build', discoveryCwd: SOURCE }, found());
    if (!('refused' in started)) throw new Error('expected a refusal');
    expect(started.refused).toContain(join(SOURCE, '.archon', 'workflows'));
  });

  test('a workflow source inside a checkout points at its checkout root', () => {
    const packFolder = join(SOURCE, '.archon', 'workflows', 'sdlc');
    const started = selectStartedWorkflow(
      { workflowName: 'build', discoveryCwd: packFolder },
      found(entry('build', 'bundled'))
    );
    if (!('refused' in started)) throw new Error('expected a refusal');
    // The refusal names the resolved root, which carries a drive letter on Windows.
    expect(started.refused).toContain(`did you mean ${resolve(SOURCE)}?`);
  });

  test('with a workflow source, a load error from another scope still names where it looked', () => {
    const started = selectStartedWorkflow(
      { workflowName: 'build', discoveryCwd: SOURCE },
      {
        workflows: [entry('build', 'bundled')],
        errors: [
          {
            filename: 'build.yaml',
            workflowName: 'build',
            error: 'nodes: expected array',
            errorType: 'validation_error',
          },
        ],
      }
    );
    if (!('refused' in started)) throw new Error('expected a refusal');
    expect(started.refused).toContain(join(SOURCE, '.archon', 'workflows'));
    expect(started.refused).toContain('nodes: expected array');
  });

  test('without a workflow source, the name resolves across every scope', () => {
    const global = entry('build', 'global');
    expect(selectStartedWorkflow({ workflowName: 'build' }, found(global))).toEqual({
      workflow: global.workflow,
    });
  });
});

describe('trigger check refuses what a fire refuses', () => {
  const deps = {
    loadConfig: async () => ({
      assistant: 'claude' as const,
      assistants: { claude: {}, codex: {} },
      commands: {},
    }),
    isKnownUser: async () => true,
    projectOf: async () => null,
    githubDeps: () => ({ store: { getCodebase: async () => null } }),
  };

  test.each([
    ['runEnded', 'lacks'],
    ['asksSettled', 'lacks'],
    ['runEnded', 'cannot load'],
    ['asksSettled', 'cannot load'],
  ] as const)(
    'a %s binding whose workflow source %s the workflow reports it, though a bundled one has the name',
    async (kind, state) => {
      const root = track(await mkdtemp(join(tmpdir(), 'archon-binding-workflow-')));
      const source = join(root, 'source');
      const workflowsDir = join(source, '.archon', 'workflows');
      await mkdir(workflowsDir, { recursive: true });
      const discovered = await discoverWorkflowsWithConfig(source, deps.loadConfig);
      const bundled = discovered.workflows.find(found => found.source === 'bundled');
      if (!bundled) throw new Error('expected a bundled workflow to shadow');
      if (state === 'cannot load')
        await writeFile(
          join(workflowsDir, `${bundled.workflow.name}.yaml`),
          `name: ${bundled.workflow.name}\ndescription: broken\nnodes: not-a-list\n`
        );
      const binding = {
        bindingId: 'b',
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: 'operator',
        resource: 'r',
        overlap: 'queue' as const,
        launch: {
          cwd: root,
          discoveryCwd: source,
          workflowName: bundled.workflow.name,
          inputs: {},
          isolation: { kind: 'default' as const },
        },
      };
      const problems =
        kind === 'runEnded'
          ? (
              await onBindingCheck(
                {
                  file: 'b.json',
                  sourceInstanceId: 'b',
                  binding,
                  kind: 'runEnded',
                  trigger: { workflowName: 'plan', outcome: 'ready' },
                },
                deps
              )
            ).refusals.map(({ problem }) => problem)
          : (
              await onBindingCheck(
                {
                  file: 'b.json',
                  sourceInstanceId: 'b',
                  binding,
                  kind: 'asksSettled',
                  trigger: { workflowName: 'plan', settled: 'any' },
                },
                deps
              )
            ).refusals.map(({ problem }) => problem);
      expect(problems).toContainEqual(expect.stringContaining(workflowsDir));
      if (state === 'cannot load')
        expect(problems).toContainEqual(
          expect.stringContaining(`'${bundled.workflow.name}' failed to load`)
        );
    }
  );

  test('a run-ended binding is checked as a start would be: launch.inputs and the mapped names', async () => {
    const root = track(await mkdtemp(join(tmpdir(), 'archon-binding-inputs-')));
    const workflowsDir = join(root, '.archon', 'workflows');
    await mkdir(workflowsDir, { recursive: true });
    await writeFile(
      join(workflowsDir, 'build.yaml'),
      'name: build\ndescription: build\ninputs:\n  plan: { required: true }\n  issue: { required: true }\nnodes:\n  - id: one\n    bash: echo one\n'
    );
    const check = async (inputs: Record<string, string>, mapped: string[]) =>
      (
        await onBindingCheck(
          {
            file: 'b.json',
            sourceInstanceId: 'b',
            binding: {
              bindingId: 'b',
              bindingRevision: null,
              hostId: 'host',
              runAsUserId: 'operator',
              resource: 'r',
              overlap: 'queue' as const,
              launch: { cwd: root, workflowName: 'build', inputs, isolation: { kind: 'default' } },
            },
            kind: 'runEnded',
            trigger: {
              workflowName: 'plan',
              outcome: 'ready',
              inputs: Object.fromEntries(mapped.map(name => [name, { input: name }])),
            },
          },
          deps
        )
      ).refusals.map(({ problem }) => problem);

    expect(await check({ issue: '1', stale: 'x' }, ['plan'])).toContainEqual(
      expect.stringContaining("does not declare input 'stale'")
    );
    expect(await check({}, ['plan'])).toContainEqual("Workflow 'build' requires input 'issue'.");
    expect(await check({ issue: '1' }, ['plan'])).not.toContainEqual(
      expect.stringContaining("'build'")
    );
  });

  test('an asks-settled option the asking workflow does not declare in returns.options is reported', async () => {
    const root = track(await mkdtemp(join(tmpdir(), 'archon-binding-options-')));
    const workflowsDir = join(root, '.archon', 'workflows');
    await mkdir(workflowsDir, { recursive: true });
    const asking = (options: string) =>
      `name: plan\ndescription: plan\nreturns: { node: decide, asks: asks${options} }\nnodes:\n  - id: decide\n    bash: echo '{}'\n    output_format: { type: object, properties: {} }\n`;
    await writeFile(
      join(workflowsDir, 'build.yaml'),
      'name: build\ndescription: build\nnodes:\n  - id: one\n    bash: echo one\n'
    );
    const check = async (option: string) =>
      (
        await onBindingCheck(
          {
            file: 'b.json',
            sourceInstanceId: 'b',
            binding: {
              bindingId: 'b',
              bindingRevision: null,
              hostId: 'host',
              runAsUserId: 'operator',
              resource: 'r',
              overlap: 'queue' as const,
              launch: {
                cwd: root,
                workflowName: 'build',
                inputs: {},
                isolation: { kind: 'default' },
              },
            },
            kind: 'asksSettled',
            trigger: { workflowName: 'plan', settled: 'answered', option },
          },
          deps
        )
      ).refusals.map(({ problem }) => problem);

    await writeFile(
      join(workflowsDir, 'plan.yaml'),
      asking(', options: [{ id: land, does: d, cost: c }, { id: send-back, does: d, cost: c }]')
    );
    expect(await check('one-more-round')).toEqual([expect.stringContaining('one-more-round')]);
    expect(await check('land')).toEqual([]);
    expect(await check('other')).toEqual([]);

    // With `other` closed, no answer chooses it either.
    await writeFile(
      join(workflowsDir, 'plan.yaml'),
      asking(
        ', options: [{ id: land, does: d, cost: c }, { id: send-back, does: d, cost: c }], other: false'
      )
    );
    expect(await check('other')).toEqual([expect.stringContaining("'other'")]);
    expect(await check('land')).toEqual([]);

    await writeFile(join(workflowsDir, 'plan.yaml'), asking(''));
    expect(await check('one-more-round')).toEqual([]);
  });
});

test('CHECK-12 INTEG-3 rejects trigger binding and fire for a session-input block', () => {
  const { workflow } = makeTestWorkflowWithSource(
    {
      name: 'review-cycle',
      inputs: { implementor: { session: true } },
    },
    'project'
  );
  const invocation = () =>
    resolveBindingInputs(
      { launch: { inputs: { implementor: 'audit' } }, eventInputs: {} },
      workflow
    );
  const error = /session input 'implementor'.*must be included/;
  expect(invocation).toThrow(WorkflowInputContractError);
  expect(invocation).toThrow(error);
  expect(startedWorkflowInputProblems({ workflow }, undefined, 'at-fire')).toEqual([
    expect.stringMatching(error),
  ]);
});

describe('a workflow that needs a message', () => {
  const { workflow } = makeTestWorkflowWithSource(
    { name: 'fix', inputs: { task: { required: true, from: 'message', description: 'The bug' } } },
    'project'
  );
  const text = missingInputsText(workflow, ['task'], () => '');
  const start = (
    inputs: Record<string, string>,
    startOverrides?: { message?: string; restart?: { runId: string } }
  ) =>
    resolveBindingInputs(
      { launch: { inputs }, ...(startOverrides && { startOverrides }) },
      workflow
    );

  test('takes the message of a start, and refuses one with none or with both', () => {
    expect(start({}, { message: 'the bug' })).toEqual({ task: 'the bug' });
    for (const message of [undefined, '', ' \n'])
      expect(() => start({}, { message })).toThrow(
        new BindingMissingInputsError(workflow, ['task'], { restart: false })
      );
    expect(() => start({}, {})).toThrow(text);
    expect(() => start({ task: 'a' }, { message: 'b' })).toThrow('gives both');
  });

  test('a trigger fills the input itself, and its check reports a binding that does not', () => {
    expect(start({ task: 'the bug' })).toEqual({ task: 'the bug' });
    expect(startedWorkflowInputProblems({ workflow }, {}, { mapped: [] })).toEqual([text]);
    expect(startedWorkflowInputProblems({ workflow }, { task: ' ' }, { mapped: [] })).toEqual([
      text,
    ]);
    expect(startedWorkflowInputProblems({ workflow }, {}, { mapped: ['task'] })).toEqual([]);
    expect(startedWorkflowInputProblems({ workflow }, {}, 'at-fire')).toEqual([]);
  });

  test('a restart replays the input and the message together, or says a new start is needed', () => {
    const restart = { runId: 'old' };
    expect(start({ task: 'the bug' }, { message: 'the bug', restart })).toEqual({
      task: 'the bug',
    });
    // A run recorded before the workflow declared the input.
    expect(start({}, { message: 'the bug', restart })).toEqual({ task: 'the bug' });
    expect(() => start({}, { message: ' ', restart })).toThrow(
      `A restart repeats the old start, which had no message: start the workflow anew with one. ${text}`
    );
  });
});

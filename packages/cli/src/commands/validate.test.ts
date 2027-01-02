import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { removeTempTree, trackTempRoots } from '@archon/paths/test-utils';
import type { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import type { WorkflowDisplay } from '@archon/workflows/schemas/display';
import {
  packEventBindingSchema,
  packFireBindingSchema,
  packRunEndedBindingSchema,
  packTimerBindingSchema,
} from '@archon/workflows/schemas/pack-bindings';

/** A workflow of the project, which a call without a name reports. */
const projectWorkflow = (overrides: Parameters<typeof makeTestWorkflowWithSource>[0]) =>
  makeTestWorkflowWithSource(overrides, 'project');

const mockDiscoverWorkflowsWithConfig = mock<typeof discoverWorkflowsWithConfig>(() =>
  Promise.resolve({ workflows: [], errors: [] })
);

mock.module('@archon/workflows/workflow-discovery', () => ({
  discoverWorkflowsWithConfig: mockDiscoverWorkflowsWithConfig,
}));

const mockLoadConfig = mock((_cwd?: string) =>
  Promise.resolve<{
    assistant: string | undefined;
    aliases: object;
    tiers: object;
    assistants: Record<string, object>;
    commands?: { folder?: string };
    envVars: Record<string, string> | undefined;
  }>({
    assistant: 'claude',
    aliases: {},
    tiers: {},
    assistants: { claude: {} },
    envVars: undefined,
  })
);

mock.module('@archon/core', () => ({
  loadConfig: mockLoadConfig,
}));

import { registerBuiltinProviders } from '@archon/providers/in-process';
import { answered } from '../test-support/answered';
import { validateCommandsCommand, validateWorkflowsCommand } from './validate';
import * as validator from '@archon/workflows/validator';
import * as stdout from '../utils/stdout';

// The CLI entrypoint registers providers before any command runs.
registerBuiltinProviders();

describe('validateWorkflowsCommand', () => {
  const originalLog = console.log;
  const originalError = console.error;
  const mockConsoleLog = mock<typeof console.log>(() => {});
  const mockConsoleError = mock<typeof console.error>(() => {});
  let validationCwd: string;

  beforeEach(async () => {
    validationCwd = await mkdtemp(join(tmpdir(), 'archon-cli-validate-'));
    mockDiscoverWorkflowsWithConfig.mockClear();
    mockLoadConfig.mockClear();
    mockConsoleLog.mockClear();
    mockConsoleError.mockClear();
    console.log = mockConsoleLog;
    console.error = mockConsoleError;
    mockLoadConfig.mockResolvedValue({
      assistant: 'claude',
      aliases: {},
      tiers: {},
      assistants: { claude: {} },
      envVars: undefined,
    });
  });

  function discoverPackWorkflow() {
    const entry = projectWorkflow({
      name: 'packed',
      inputs: { invocation: { required: true } },
      nodes: [{ id: 'run', bash: 'true' }],
    });
    entry.workflow.pack = {
      key: 'example',
      workflow: entry.workflow.name,
      source: 'project',
      settings: {
        ci: { type: 'enum', values: ['forge', 'none'] },
        merge_lane: { type: 'enum', values: ['auto', 'manual'] },
        invocation: { type: 'string', required: true },
      },
    };
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({ workflows: [entry], errors: [] });
    return entry;
  }

  async function writePackSettings(text: string): Promise<string> {
    const path = join(validationCwd, '.archon', 'packs', 'example.yaml');
    await mkdir(join(validationCwd, '.archon', 'packs'), { recursive: true });
    await writeFile(path, text);
    return path;
  }

  test('reports every invalid pack setting with its file', async () => {
    const entry = discoverPackWorkflow();
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({
      workflows: [
        entry,
        projectWorkflow({ name: 'independent', nodes: [{ id: 'run', bash: 'true' }] }),
      ],
      errors: [],
    });
    const path = await writePackSettings('settings:\n  ci: nonne\n  merge_lane: manul\n');
    expect(await validateWorkflowsCommand(validationCwd)).toBe(1);
    const output = mockConsoleLog.mock.calls.flat().join('\n');
    expect(output).toContain(`${path}: setting 'ci'`);
    expect(output).toContain(`${path}: setting 'merge_lane'`);
  });

  test('shows a load error with the file it came from', async () => {
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({
      workflows: [],
      errors: [
        {
          filename: 'bad.yaml',
          workflowName: 'v1..2',
          error: "Invalid workflow name 'v1..2'",
          errorType: 'validation_error',
        },
      ],
    });
    expect(await validateWorkflowsCommand(validationCwd)).toBe(1);
    const output = mockConsoleLog.mock.calls.flat().join('\n');
    expect(output).toContain('v1..2 (bad.yaml)');
    expect(output).toContain("Invalid workflow name 'v1..2'");
  });

  test('reports a load error that names its node field on that node and field', async () => {
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({
      workflows: [],
      errors: [
        {
          filename: 'planner.yaml',
          workflowName: 'planner',
          error: "Node 'plan' field 'command': Command file is empty: plan.md",
          errorType: 'validation_error',
          problems: [
            { nodeId: 'plan', field: 'command', message: 'Command file is empty: plan.md' },
          ],
        },
      ],
    });
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      expect(await validateWorkflowsCommand(validationCwd, undefined, true)).toBe(1);
      const output = JSON.parse(String(write.mock.calls[0]?.[0]));
      expect(output.results[0].issues).toEqual([
        {
          level: 'error',
          nodeId: 'plan',
          field: 'command',
          message: 'Command file is empty: plan.md',
        },
      ]);
    } finally {
      write.mockRestore();
    }
  });

  test('reports undeclared pack settings in JSON with the run-start diagnostic', async () => {
    discoverPackWorkflow();
    const path = await writePackSettings('settings:\n  unknown: value\n');
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      expect(await validateWorkflowsCommand(validationCwd, 'packed', true)).toBe(1);
      const output = JSON.parse(String(write.mock.calls[0]?.[0]));
      expect(output.results).toEqual([
        {
          workflowName: 'packed',
          valid: false,
          issues: [
            {
              level: 'error',
              field: 'pack_settings',
              message: `${path}: unknown setting 'unknown'; pack 'example' declares 'ci', 'invocation', 'merge_lane'`,
            },
          ],
        },
      ]);
      expect(output.summary.errors).toBe(1);
      for (const yaml of ['settings: [', '[]', 'settings: []']) {
        await writePackSettings(yaml);
        write.mockClear();
        expect(await validateWorkflowsCommand(validationCwd, 'packed', true)).toBe(1);
        const invalid = JSON.parse(String(write.mock.calls[0]?.[0]));
        expect(invalid.results[0].valid).toBe(false);
        expect(invalid.results[0].issues).toEqual([
          {
            level: 'error',
            field: 'pack_settings',
            message: expect.stringContaining(path),
          },
        ]);
        expect(invalid.summary.errors).toBe(1);
      }
    } finally {
      write.mockRestore();
    }
  });

  // Both directions of the misnamed file are read in pack-settings.test.ts; this is the warning's way out.
  test('warns, naming both files, when an owned pack has its settings under its bare key', async () => {
    const entry = discoverPackWorkflow();
    entry.workflow.pack = {
      ...entry.workflow.pack!,
      published: { owner: 'acme', name: 'example' },
    };
    const packs = join(validationCwd, '.archon', 'packs');
    await mkdir(packs, { recursive: true });
    await writeFile(join(packs, 'example.yaml'), 'settings:\n  invocation: x\n');
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    const warnings = async (): Promise<{ field: string; message: string }[]> => {
      write.mockClear();
      await validateWorkflowsCommand(validationCwd, 'packed', true);
      const output = JSON.parse(String(write.mock.calls[0]?.[0]));
      return output.results[0].issues.filter((i: { level: string }) => i.level === 'warning');
    };
    try {
      const [warning, ...rest] = await warnings();
      expect(rest).toEqual([]);
      expect(warning?.field).toBe('pack_settings');
      expect(warning?.message).toContain('.archon/packs/acme.example.yaml');
      expect(warning?.message).toContain('.archon/packs/example.yaml');

      await writeFile(join(packs, 'acme.example.yaml'), '');
      expect(await warnings()).toEqual([]);
    } finally {
      write.mockRestore();
    }
  });

  test('warns about a declared forge operation no installed plugin advertises', async () => {
    const entry = discoverPackWorkflow();
    entry.workflow.pack = {
      key: 'example',
      workflow: entry.workflow.name,
      source: 'project',
      forge: { operations: ['pr.view', 'made.up'] },
    };
    // An install with only the source GitHub plugin, which advertises `pr.view`.
    const home = join(validationCwd, 'home');
    await mkdir(home, { recursive: true });
    await writeFile(join(home, 'config.yaml'), 'forge:\n  scanPath: false\n');
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      expect(
        await validateWorkflowsCommand(validationCwd, 'packed', true, {
          HOME: home,
          ARCHON_HOME: home,
          PATH: process.env.PATH,
        })
      ).toBe(0);
      const output = JSON.parse(String(write.mock.calls[0]?.[0]));
      expect(output.results[0].issues).toEqual([
        expect.objectContaining({
          level: 'warning',
          field: 'pack_forge',
          message: expect.stringContaining("'made.up'"),
        }),
      ]);
      // The hint's update step takes an id, and says where to find it.
      const { hint } = output.results[0].issues[0];
      expect(hint).toContain('`archon plugin update <id>`');
      expect(hint).toContain('`archon plugin list`');
    } finally {
      write.mockRestore();
    }
  });

  test('warns for each pack stage outcome that starts nothing, asks nothing and ends nothing', async () => {
    const entry = projectWorkflow({
      name: 'review',
      nodes: [
        {
          id: 'decide',
          bash: 'true',
          output_format: {
            type: 'object',
            properties: {
              outcome: {
                type: 'string',
                enum: ['close', 'not_ready', 'again', 'ready', 'rejected'],
              },
            },
            required: ['outcome'],
          },
        },
      ],
      returns: 'decide',
      result: { outcome: 'outcome', ends: ['close'], stops: ['rejected'] },
    });
    entry.workflow.pack = {
      key: 'example',
      workflow: 'review',
      source: 'project',
      bindings: {
        review: packFireBindingSchema.parse({
          workflow: 'review',
          resource: 'review',
          overlap: 'queue',
        }),
        'build-after-review': packRunEndedBindingSchema.parse({
          workflow: 'build',
          resource: 'build',
          overlap: 'queue',
          run_ended: { workflow: 'review', outcome: 'ready' },
        }),
      },
    };
    // The stage the binding starts is in the pack, so the binding is usable.
    const build = projectWorkflow({
      name: 'build',
      nodes: [{ id: 'run', bash: 'true' }],
    });
    build.workflow.pack = { key: 'example', workflow: 'build', source: 'project' };
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({ workflows: [entry, build], errors: [] });
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      expect(await validateWorkflowsCommand(validationCwd, 'review', true)).toBe(0);
      const output = JSON.parse(String(write.mock.calls[0]?.[0]));
      // One for each forgotten outcome; `close` ends the item, `ready` starts `build` and
      // `rejected` is a stated stop.
      expect(output.results[0].issues).toEqual(
        ['not_ready', 'again'].map(outcome =>
          expect.objectContaining({
            level: 'warning',
            field: 'stops',
            message: expect.stringContaining(`outcome '${outcome}'`),
          })
        )
      );
    } finally {
      write.mockRestore();
    }
  });

  test('tells once per included workflow what an include drops, without a warning', async () => {
    const host = {
      ...makeTestWorkflowWithSource({ name: 'host', nodes: [{ id: 'run', bash: 'true' }] }),
      droppedByIncludes: [
        {
          block: 'block',
          fields: [
            { field: 'mutates_checkout', unset: 'is true' },
            { field: 'resource', unset: 'holds no slot' },
          ],
        },
      ],
    };
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({ workflows: [host], errors: [] });
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      expect(await validateWorkflowsCommand(validationCwd, 'host', true)).toBe(0);
      const output = JSON.parse(String(write.mock.calls[0]?.[0]));
      expect(output.results[0].issues).toEqual([
        expect.objectContaining({
          level: 'info',
          field: 'include',
          message:
            "includes 'block' and ignores its mutates_checkout, resource, which only the workflow being run can set. In a run of 'host', mutates_checkout is true; resource holds no slot",
        }),
      ]);
      expect(output.summary.warnings).toBe(0);
    } finally {
      write.mockRestore();
    }
  });

  test("checks the pack document's groups against the stages its declared bindings put in flow", async () => {
    const review = projectWorkflow({
      name: 'review',
      nodes: [
        {
          id: 'decide',
          bash: 'true',
          output_format: {
            type: 'object',
            properties: { outcome: { type: 'string', enum: ['ready', 'close'] } },
            required: ['outcome'],
          },
        },
      ],
      returns: 'decide',
      result: { outcome: 'outcome', ends: ['close'] },
    });
    const bindings = {
      'build-after-review': packRunEndedBindingSchema.parse({
        workflow: 'build',
        resource: 'build',
        overlap: 'queue',
        run_ended: { workflow: 'review', outcome: 'ready' },
      }),
    };
    review.workflow.pack = { key: 'factory', workflow: 'review', source: 'project', bindings };
    const member = (name: string) => {
      const entry = projectWorkflow({ name, nodes: [{ id: 'run', bash: 'true' }] });
      entry.workflow.pack = { key: 'factory', workflow: name, source: 'project', bindings };
      return entry;
    };
    // `helper` is a workflow of the pack that no binding puts in flow: no group must hold it.
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({
      workflows: [review, member('build'), member('helper')],
      errors: [],
    });
    // No `document` key: the pack's how-it-works.md is read.
    await writeFile(
      join(validationCwd, 'archon-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'workflow-pack',
        name: 'factory',
        description: 'Factory workflows',
        entrypoints: { review: 'review/review.yaml', build: 'build/build.yaml' },
      })
    );
    const document = (frontmatter: string) =>
      writeFile(join(validationCwd, 'how-it-works.md'), `---\n${frontmatter}---\n# How\n`);
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    const run = async () => {
      write.mockClear();
      const code = await validateWorkflowsCommand(validationCwd, undefined, true);
      const results = JSON.parse(String(write.mock.calls[0]?.[0]))
        .results as validator.WorkflowValidationResult[];
      const issues = results.find(r => r.workflowName === 'archon-plugin.json')?.issues ?? [];
      return { code, issues };
    };
    try {
      // The manifest names no document: the warning says which file was read, and why.
      await document('colour: blue\ngroups:\n  - name: Make\n    stages: [review, build]\n');
      const warned = await run();
      expect(warned.code).toBe(0);
      expect(warned.issues).toHaveLength(1);
      expect(warned.issues[0]).toMatchObject({ level: 'warning', field: 'pack_document' });

      await document('groups:\n  - name: Make\n    stages: [review, build, ghost]\n');
      const stale = await run();
      expect(stale.code).toBe(1);
      expect(stale.issues.map(issue => issue.level)).toEqual(['error']);
      expect(stale.issues[0]?.message).toContain("'ghost'");
      // The hint names the file and how to name a document, not a manifest key that is absent.
      expect(stale.issues[0]?.hint).toContain("manifest's `document`");

      await document('groups:\n  - name: Make\n    stages: [review]\n');
      const ungrouped = await run();
      expect(ungrouped.code).toBe(1);
      expect(ungrouped.issues.map(issue => issue.level)).toEqual(['error']);
      expect(ungrouped.issues[0]?.message).toContain("'build'");

      await document('groups:\n  - name: Make\n    stages: [review, build]\nexit: ghost\n');
      const exit = await run();
      expect(exit.code).toBe(1);
      expect(exit.issues.map(issue => issue.level)).toEqual(['error']);
    } finally {
      write.mockRestore();
    }
  });

  test('warns for each in-flow stage, step and outcome without display words, and refuses a replaces naming a stage the pack has', async () => {
    const bindings = {
      'build-after-review': packRunEndedBindingSchema.parse({
        workflow: 'build',
        resource: 'build',
        overlap: 'queue',
        run_ended: { workflow: 'review', outcome: 'ready' },
      }),
    };
    const reviewWith = (worded: boolean) => {
      const entry = projectWorkflow({
        name: 'review',
        nodes: [
          {
            id: 'decide',
            bash: 'true',
            ...(worded ? { display: { label: 'Decides' } } : {}),
            output_format: {
              type: 'object',
              properties: { outcome: { type: 'string', enum: ['ready', 'close'] } },
              required: ['outcome'],
            },
          },
        ],
        returns: 'decide',
        result: { outcome: 'outcome', ends: ['close'] },
      });
      entry.workflow.pack = { key: 'factory', workflow: 'review', source: 'project', bindings };
      if (worded)
        entry.workflow.display = {
          label: 'Review',
          outcomes: { ready: { label: 'ready' }, close: { label: 'closed' } },
          replaces: [{ workflow: 'build' }],
        };
      return entry;
    };
    const build = projectWorkflow({
      name: 'build',
      nodes: [{ id: 'run', bash: 'true', display: { label: 'Builds it' } }],
    });
    build.workflow.pack = { key: 'factory', workflow: 'build', source: 'project', bindings };
    build.workflow.display = { label: 'Build' };
    // A workflow of the pack that no binding puts in flow, with no words at all: no item stands at it.
    const helper = projectWorkflow({
      name: 'helper',
      nodes: [{ id: 'help', bash: 'true' }],
    });
    helper.workflow.pack = { key: 'factory', workflow: 'helper', source: 'project', bindings };
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({
      workflows: [reviewWith(false), build, helper],
      errors: [],
    });
    await writeFile(
      join(validationCwd, 'archon-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'workflow-pack',
        name: 'factory',
        description: 'Factory workflows',
        entrypoints: { review: 'review/review.yaml', build: 'build/build.yaml' },
      })
    );
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    const run = async () => {
      write.mockClear();
      const code = await validateWorkflowsCommand(validationCwd, undefined, true);
      const results = JSON.parse(String(write.mock.calls[0]?.[0]))
        .results as validator.WorkflowValidationResult[];
      const display = (workflow: string) =>
        (results.find(r => r.workflowName === workflow)?.issues ?? []).filter(
          issue => issue.field === 'display'
        );
      return { code, display };
    };
    try {
      const bare = await run();
      expect(bare.code).toBe(0);
      expect(bare.display('review').map(issue => [issue.level, issue.message])).toEqual([
        ['warning', "stage 'review' has no display.label"],
        ['warning', "step 'decide' of stage 'review' has no display.label"],
        ['warning', "outcome 'ready' of stage 'review' has no display.outcomes label"],
        ['warning', "outcome 'close' of stage 'review' has no display.outcomes label"],
      ]);
      // Every word given: nothing to say.
      expect(bare.display('build')).toEqual([]);
      // Out of flow: no warning, however wordless.
      expect(bare.display('helper')).toEqual([]);

      mockDiscoverWorkflowsWithConfig.mockResolvedValue({
        workflows: [reviewWith(true), build, helper],
        errors: [],
      });
      const replaced = await run();
      expect(replaced.code).toBe(1);
      expect(replaced.display('review').map(issue => [issue.level, issue.message])).toEqual([
        [
          'error',
          "stage 'review' display.replaces names 'build', which the pack still has as a stage",
        ],
      ]);
    } finally {
      write.mockRestore();
    }
  });

  test('refuses a mark with an unknown means, a results pointer the result lacks, and a retired workflow replaced twice', async () => {
    const bindings = {
      'build-after-review': packRunEndedBindingSchema.parse({
        workflow: 'build',
        resource: 'build',
        overlap: 'queue',
        run_ended: { workflow: 'review', outcome: 'ready' },
      }),
    };
    const stage = (name: string, display: WorkflowDisplay) => {
      const entry = projectWorkflow({
        name,
        nodes: [
          {
            id: 'decide',
            bash: 'true',
            display: { label: 'Decides' },
            output_format: {
              type: 'object',
              properties: {
                outcome: { type: 'string', enum: ['ready', 'close'] },
                round: { type: 'integer' },
              },
              required: ['outcome'],
            },
          },
        ],
        returns: 'decide',
        result: { outcome: 'outcome' },
      });
      entry.workflow.pack = { key: 'factory', workflow: name, source: 'project', bindings };
      entry.workflow.display = {
        outcomes: { ready: { label: 'ready' }, close: { label: 'closed' } },
        ...display,
      };
      return entry;
    };
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({
      workflows: [
        stage('review', {
          label: 'Review',
          marks: [{ node: 'decide', outcome: 'close', means: 'retruns' }],
          results: { round: '/round', allowance: '/allowance' },
          replaces: [
            { workflow: 'deliver' },
            { workflow: 'older', marks: [{ node: 'x', outcome: 'y', means: 'approved' }] },
          ],
        }),
        stage('build', { label: 'Build', replaces: [{ workflow: 'deliver' }] }),
      ],
      errors: [],
    });
    await writeFile(
      join(validationCwd, 'archon-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'workflow-pack',
        name: 'factory',
        description: 'Factory workflows',
        entrypoints: { review: 'review/review.yaml', build: 'build/build.yaml' },
      })
    );
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      const code = await validateWorkflowsCommand(validationCwd, undefined, true);
      const results = JSON.parse(String(write.mock.calls[0]?.[0]))
        .results as validator.WorkflowValidationResult[];
      const errors = (workflow: string) =>
        (results.find(r => r.workflowName === workflow)?.issues ?? [])
          .filter(issue => issue.field === 'display' && issue.level === 'error')
          .map(issue => issue.message);
      expect(code).toBe(1);
      expect(errors('review')).toEqual([
        "Workflow 'review' display.marks: step 'decide' outcome 'close' means 'retruns', which no reader knows (known: returns, approves)",
        "Workflow 'review' display.replaces 'older' marks: step 'x' outcome 'y' means 'approved', which no reader knows (known: returns, approves)",
        "Workflow 'review' display.results 'allowance' points at '/allowance', which node 'decide' output_format does not declare",
      ]);
      expect(errors('build')).toEqual([
        "stage 'build' display.replaces names 'deliver', which stage 'review' already replaces",
      ]);
    } finally {
      write.mockRestore();
    }
  });

  test('refuses a wake binding that reads an input the waiting workflow does not declare', async () => {
    // `host` waits and `land` is started; only `land` declares `land_on`, and the read is
    // of the waiting run.
    const host = projectWorkflow({
      name: 'host',
      inputs: { item: { required: true } },
      nodes: [{ id: 'run', bash: 'true' }],
    });
    const land = projectWorkflow({
      name: 'land',
      inputs: { item: { required: true }, land_on: { required: true } },
      nodes: [{ id: 'run', bash: 'true' }],
    });
    const bindings = {
      'checks-done': packEventBindingSchema.parse({
        workflow: 'land',
        resource: 'land',
        overlap: 'queue',
        event: { kind: 'check.changed', actions: ['changed'] },
        wake: { workflow: 'host', wait: 'checks', about: 'check.revision' },
        inputs: { item: { input: 'item' }, land_on: { input: 'land_on' } },
      }),
    };
    host.workflow.pack = { key: 'example', workflow: 'host', source: 'project', bindings };
    land.workflow.pack = { key: 'example', workflow: 'land', source: 'project', bindings };
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({ workflows: [host, land], errors: [] });
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      expect(await validateWorkflowsCommand(validationCwd, undefined, true)).toBe(1);
      const output = JSON.parse(String(write.mock.calls[0]?.[0])) as {
        results: { workflowName: string; issues: { field: string }[] }[];
      };
      const reported = output.results.flatMap(result =>
        result.issues
          .filter(issue => issue.field === 'pack_bindings')
          .map(issue => ({ workflow: result.workflowName, issue }))
      );
      expect(reported).toEqual([
        {
          workflow: 'host',
          issue: expect.objectContaining({
            level: 'error',
            message:
              "binding 'checks-done' in .pack/pack.yaml: input 'land_on' reads 'land_on', which 'host' does not declare",
          }),
        },
      ]);
    } finally {
      write.mockRestore();
    }
  });

  test('refuses a pack binding that never gives its workflow the message it needs', async () => {
    const fix = projectWorkflow({
      name: 'fix',
      inputs: { task: { required: true, from: 'message' } },
      nodes: [{ id: 'run', bash: 'true' }],
    });
    // A workflow without `inputs:` takes what the operator's repository fills in.
    const plain = projectWorkflow({
      name: 'plain',
      nodes: [{ id: 'run', bash: 'true' }],
    });
    const timer = (inputs: object, workflow = 'fix') =>
      packTimerBindingSchema.parse({
        workflow,
        resource: 'fix',
        overlap: 'queue',
        schedule: { interval_seconds: 60 },
        inputs,
      });
    const bindings = {
      none: timer({}),
      blank: timer({ task: ' ' }),
      text: timer({ task: 'tidy up' }),
      repository: timer({ task: { repo: 'path' } }),
      passed: timer({ repo: { repo: 'path' } }, 'plain'),
      fired: packFireBindingSchema.parse({ workflow: 'fix', resource: 'fix', overlap: 'queue' }),
    };
    for (const { workflow } of [fix, plain])
      workflow.pack = { key: 'example', workflow: workflow.name, source: 'project', bindings };
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({ workflows: [fix, plain], errors: [] });
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      expect(await validateWorkflowsCommand(validationCwd, undefined, true)).toBe(1);
      const output = JSON.parse(String(write.mock.calls[0]?.[0])) as {
        results: { issues: { field: string; message: string; level: string }[] }[];
      };
      const reported = output.results
        .flatMap(result => result.issues)
        .filter(issue => issue.field === 'pack_bindings');
      expect(reported).toEqual(
        ['none', 'blank'].map(id =>
          expect.objectContaining({
            level: 'error',
            message: expect.stringContaining(
              `binding '${id}' in .pack/pack.yaml: Workflow 'fix' needs a message.`
            ),
          })
        )
      );
    } finally {
      write.mockRestore();
    }
  });

  test('gives no stops warning for a quiet outcome of a workflow no binding starts', async () => {
    const entry = projectWorkflow({
      name: 'standalone',
      nodes: [
        {
          id: 'decide',
          bash: 'true',
          output_format: {
            type: 'object',
            properties: { outcome: { type: 'string', enum: ['done', 'not_ready'] } },
            required: ['outcome'],
          },
        },
      ],
      returns: 'decide',
      result: { outcome: 'outcome', ends: ['done'] },
    });
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({ workflows: [entry], errors: [] });
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      expect(await validateWorkflowsCommand(validationCwd, 'standalone', true)).toBe(0);
      const output = JSON.parse(String(write.mock.calls[0]?.[0]));
      expect(output.results[0].issues).toEqual([]);
    } finally {
      write.mockRestore();
    }
  });

  test('accepts valid or absent pack settings without requiring invocation inputs', async () => {
    discoverPackWorkflow();
    expect(await validateWorkflowsCommand(validationCwd)).toBe(0);
    await writePackSettings('settings:\n  ci: none\n  merge_lane: manual\n');
    expect(await validateWorkflowsCommand(validationCwd, 'packed')).toBe(0);
  });

  /** A workflow of a pack that requires `max_usd`. */
  function budgetPackWorkflow(options: Parameters<typeof makeTestWorkflowWithSource>[0]) {
    const entry = makeTestWorkflowWithSource(options);
    entry.workflow.pack = {
      key: 'example',
      workflow: entry.workflow.name,
      source: 'project',
      settings: { max_usd: { type: 'string', required: true } },
    };
    return entry;
  }

  /** The errors `validate` gives the workflow `name`, and its exit code. */
  async function settingErrors(
    workflows: ReturnType<typeof makeTestWorkflowWithSource>[],
    name: string,
    source?: string
  ): Promise<{
    exit: number;
    errors: { level: string; nodeId?: string; field: string; message: string }[];
  }> {
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({ workflows, errors: [] });
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      const exit = await validateWorkflowsCommand(
        validationCwd,
        name,
        true,
        undefined,
        undefined,
        source
      );
      const output = JSON.parse(String(write.mock.calls[0]?.[0])) as {
        results: {
          workflowName: string;
          issues: { level: string; nodeId?: string; field: string; message: string }[];
        }[];
      };
      const errors = output.results
        .filter(result => result.workflowName === name)
        .flatMap(result => result.issues.filter(issue => issue.level === 'error'));
      return { exit, errors };
    } finally {
      write.mockRestore();
    }
  }

  test('fails a workflow whose required pack setting has no value, naming the pack and file', async () => {
    const entry = budgetPackWorkflow({ name: 'nightly', nodes: [{ id: 'run', bash: 'true' }] });
    const { exit, errors } = await settingErrors([entry], 'nightly');
    expect(exit).toBe(1);
    expect(errors).toHaveLength(1);
    const file = join(validationCwd, '.archon', 'packs', 'example.yaml');
    expect(errors[0]?.message).toContain(`${file}: pack 'example' requires setting 'max_usd'`);

    await writePackSettings('settings:\n  max_usd: 5\n');
    expect(await settingErrors([entry], 'nightly')).toEqual({ exit: 0, errors: [] });
  });

  test('fails the node that starts a workflow its pack settings would refuse', async () => {
    const parent = (withInputs: Record<string, string> = {}) =>
      makeTestWorkflowWithSource(
        { name: 'parent', nodes: [{ id: 'start', workflow: 'nightly', with: withInputs }] },
        'project'
      );
    const nodes = [{ id: 'run', bash: 'true' }];
    const child = budgetPackWorkflow({ name: 'nightly', nodes });

    const missing = await settingErrors([parent(), child], 'parent');
    expect(missing.exit).toBe(1);
    expect(missing.errors).toEqual([
      expect.objectContaining({
        nodeId: 'start',
        field: 'pack_settings',
        message: expect.stringContaining("pack 'example' requires setting 'max_usd'"),
      }),
    ]);

    // With an explicit source the child may be in a scope that is not reported.
    const elsewhere = { ...child, source: 'global' as const };
    const fromSource = await settingErrors([parent(), elsewhere], 'parent', validationCwd);
    expect(fromSource.errors).toHaveLength(1);

    // `with:` satisfies the setting only through an input the child declares itself.
    const declaring = budgetPackWorkflow({
      name: 'nightly',
      inputs: { max_usd: { description: 'budget' } },
      nodes,
    });
    expect((await settingErrors([parent({ max_usd: '5' }), declaring], 'parent')).errors).toEqual(
      []
    );
    expect((await settingErrors([parent({ max_usd: '5' }), child], 'parent')).errors).toEqual(
      missing.errors
    );

    // A run may write its child first, so a target that does not exist is not reported.
    expect((await settingErrors([parent()], 'parent')).errors).toEqual([]);
  });

  test('a named workflow warns on the node whose child does not load, and still exits 0', async () => {
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({
      workflows: [projectWorkflow({ name: 'parent', nodes: [{ id: 'call', workflow: 'child' }] })],
      errors: [
        {
          filename: 'child.yaml',
          workflowName: 'child',
          error: "Node 'a' depends_on unknown node 'nope'",
          errorType: 'validation_error',
          source: 'project',
        },
      ],
    });
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      expect(await validateWorkflowsCommand(validationCwd, 'parent', true)).toBe(0);
      const output = JSON.parse(String(write.mock.calls[0]?.[0]));
      expect(output.results).toEqual([
        expect.objectContaining({
          workflowName: 'parent',
          issues: [expect.objectContaining({ level: 'warning', nodeId: 'call' })],
        }),
      ]);
    } finally {
      write.mockRestore();
    }
  });

  test('passes effective Claude config dir and user setting source into resource validation', async () => {
    const configDir = join(validationCwd, 'custom-claude');
    const skillDir = join(configDir, 'skills', 'custom-skill');
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '# custom\n');
    mockLoadConfig.mockResolvedValue({
      assistant: 'claude',
      aliases: {},
      tiers: {},
      assistants: { claude: { settingSources: ['user'] } },
      envVars: { CLAUDE_CONFIG_DIR: configDir },
    });
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({
      workflows: [
        makeTestWorkflowWithSource(
          {
            name: 'custom-skill-workflow',
            provider: 'claude',
            nodes: [{ id: 'step1', prompt: 'hello', skills: ['custom-skill'] }],
          },
          'project'
        ),
      ],
      errors: [],
    });

    const exitCode = await validateWorkflowsCommand(validationCwd);

    expect(exitCode).toBe(0);
    expect(JSON.stringify(mockConsoleLog.mock.calls)).toContain('1 valid, 0 with errors');
  });

  test('passes project-only Claude setting source so a custom user skill is rejected', async () => {
    const configDir = join(validationCwd, 'custom-claude');
    const skillDir = join(configDir, 'skills', 'user-only');
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '# user only\n');
    mockLoadConfig.mockResolvedValue({
      assistant: 'claude',
      aliases: {},
      tiers: {},
      assistants: { claude: { settingSources: ['project'] } },
      envVars: { CLAUDE_CONFIG_DIR: configDir },
    });
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({
      workflows: [
        makeTestWorkflowWithSource(
          {
            name: 'excluded-user-skill',
            provider: 'claude',
            nodes: [{ id: 'step1', prompt: 'hello', skills: ['user-only'] }],
          },
          'project'
        ),
      ],
      errors: [],
    });

    const exitCode = await validateWorkflowsCommand(validationCwd);

    expect(exitCode).toBe(1);
    expect(JSON.stringify(mockConsoleLog.mock.calls)).toContain(
      "skill 'user-only' not found in an enabled skill directory"
    );
  });

  /** The exit code of a JSON check of the project, run in `folder` of it. */
  const validateFrom = (folder: string) =>
    validateWorkflowsCommand(
      validationCwd,
      undefined,
      true,
      process.env,
      join(validationCwd, folder)
    );

  test.each(['.', 'review'])('from %s, warns about unknown manifest keys', async folder => {
    const manifest = {
      schemaVersion: 1,
      kind: 'workflow-pack',
      name: 'review-kit',
      description: 'Review workflows',
      entrypoints: { review: 'review/review.yaml' },
    };
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({ workflows: [], errors: [] });
    const manifestFile = join(validationCwd, 'archon-plugin.json');
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      await writeFile(manifestFile, JSON.stringify(manifest));
      expect(await validateFrom(folder)).toBe(0);
      expect(JSON.parse(String(write.mock.calls[0]?.[0])).results).toEqual([]);

      await writeFile(
        manifestFile,
        JSON.stringify({ ...manifest, skils: [], compatibility: { archon: '>=0.1.0', min: 1 } })
      );
      write.mockClear();
      expect(await validateFrom(folder)).toBe(0);
      const warning = (key: string) => ({
        level: 'warning',
        field: 'manifest_unknown_key',
        message: `unknown key '${key}' is ignored`,
        hint: 'Check the spelling. A key a newer Archon reads is ignored by this one.',
      });
      expect(JSON.parse(String(write.mock.calls[0]?.[0])).results).toEqual([
        {
          workflowName: 'archon-plugin.json',
          filename: 'archon-plugin.json',
          valid: true,
          issues: [warning('skils'), warning('compatibility.min')],
        },
      ]);
    } finally {
      write.mockRestore();
    }
  });

  test.each(['.', 'review'])('from %s, refuses a skill without SKILL.md', async folder => {
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({ workflows: [], errors: [] });
    await writeFile(
      join(validationCwd, 'archon-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'workflow-pack',
        name: 'review-kit',
        description: 'Review workflows',
        entrypoints: { review: 'review/review.yaml' },
        skill: { name: 'review-kit', path: 'skill' },
      })
    );
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      await mkdir(join(validationCwd, 'skill'));
      expect(await validateFrom(folder)).toBe(1);
      expect(JSON.parse(String(write.mock.calls[0]?.[0])).results).toEqual([
        {
          workflowName: 'archon-plugin.json',
          filename: 'archon-plugin.json',
          valid: false,
          issues: [
            {
              level: 'error',
              field: 'manifest_skill',
              message: 'skill "review-kit" names skill, which has no SKILL.md',
              hint: 'archon plugin add refuses this pack until the folder holds a SKILL.md.',
            },
          ],
        },
      ]);

      await writeFile(join(validationCwd, 'skill', 'SKILL.md'), '# Review kit\n');
      write.mockClear();
      expect(await validateFrom(folder)).toBe(0);
      expect(JSON.parse(String(write.mock.calls[0]?.[0])).results).toEqual([]);
    } finally {
      write.mockRestore();
    }
  });

  test('refuses a binding to a workflow the pack folder manifest does not list, from anywhere', async () => {
    // The pack's own manifest and declaration decide, not which workflows discovery loaded.
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({
      workflows: [
        makeTestWorkflowWithSource(
          { name: 'plan', nodes: [{ id: 'run', bash: 'true' }] },
          'project'
        ),
      ],
      errors: [],
    });
    const source = await mkdtemp(join(tmpdir(), 'archon-cli-validate-pack-'));
    for (const dir of [source, validationCwd]) {
      await writeFile(
        join(dir, 'archon-plugin.json'),
        JSON.stringify({
          schemaVersion: 1,
          kind: 'workflow-pack',
          name: 'factory',
          description: 'Factory workflows',
          entrypoints: { plan: 'plan/plan.yaml' },
        })
      );
      await mkdir(join(dir, '.pack'), { recursive: true });
      await writeFile(
        join(dir, '.pack', 'pack.yaml'),
        'bindings:\n  plan-after-triage:\n    workflow: plan\n    resource: plan\n    overlap: queue\n    run_ended: { workflow: triage, outcome: done }\n'
      );
    }
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    const refusal = async (pluginRoot: string, workflowSource?: string) => {
      write.mockClear();
      expect(
        await validateWorkflowsCommand(
          validationCwd,
          undefined,
          true,
          process.env,
          pluginRoot,
          workflowSource
        )
      ).toBe(1);
      const { results } = JSON.parse(String(write.mock.calls[0]?.[0])) as {
        results: validator.WorkflowValidationResult[];
      };
      return results.find(r => r.workflowName === 'factory: .pack/pack.yaml')?.issues;
    };
    try {
      const expected = [
        expect.objectContaining({
          level: 'error',
          field: 'pack_bindings',
          message:
            "Binding 'plan-after-triage' names workflow 'triage', which pack 'factory' does not provide.",
        }),
      ];
      // As --workflow-source, and from a workflow folder of the project's own pack folder.
      expect(await refusal(validationCwd, source)).toEqual(expected);
      expect(await refusal(join(validationCwd, 'plan'))).toEqual(expected);
    } finally {
      write.mockRestore();
      await removeTempTree(source);
    }
  });

  test('refuses a pack binding that restarts the workflow whose end fires it on the same item', async () => {
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({ workflows: [], errors: [] });
    await writeFile(
      join(validationCwd, 'archon-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'workflow-pack',
        name: 'factory',
        description: 'Factory workflows',
        entrypoints: { land: 'land/land.yaml' },
      })
    );
    await mkdir(join(validationCwd, '.pack'), { recursive: true });
    await writeFile(
      join(validationCwd, '.pack', 'pack.yaml'),
      'bindings:\n  land-after-land-moved:\n    workflow: land\n    resource: land\n    overlap: queue\n    run_ended: { workflow: land, outcome: moved }\n'
    );
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      expect(await validateWorkflowsCommand(validationCwd, undefined, true)).toBe(1);
      const { results } = JSON.parse(String(write.mock.calls[0]?.[0])) as {
        results: validator.WorkflowValidationResult[];
      };
      expect(results.find(r => r.workflowName === 'factory: .pack/pack.yaml')?.issues).toEqual([
        expect.objectContaining({
          level: 'error',
          field: 'pack_bindings',
          // The text `archon pack bindings` refuses the same binding with.
          message:
            "Binding 'land-after-land-moved' (outcome 'moved'): binding starts 'land', the workflow whose end fires it: each run that completes with 'moved' starts another on the same item",
          hint: expect.stringContaining('run_ended.linked'),
        }),
      ]);
    } finally {
      write.mockRestore();
    }
  });

  test('refuses the same self-start in a pack folder without a manifest, and spares a linked one', async () => {
    // The pack's stages are every discovered workflow keyed `kit`, from every scope, as
    // `archon pack bindings` reads them (`packStages`): here `land` comes from the home copy.
    const stage = (name: string, source: 'project' | 'global') => {
      const entry = makeTestWorkflowWithSource(
        { name, nodes: [{ id: 'run', bash: 'true' }] },
        source
      );
      entry.workflow.pack = { key: 'kit', workflow: name, source };
      return entry;
    };
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({
      workflows: [stage('plan', 'project'), stage('land', 'global')],
      errors: [],
    });
    const packDir = join(validationCwd, '.archon', 'workflows', 'kit');
    await mkdir(join(packDir, 'land'), { recursive: true });
    await writeFile(join(packDir, 'land', 'land.yaml'), 'name: land\n');
    await mkdir(join(packDir, '.pack'), { recursive: true });
    const declare = (runEnded: string) =>
      writeFile(
        join(packDir, '.pack', 'pack.yaml'),
        `bindings:\n  land-after-land:\n    workflow: land\n    resource: land\n    overlap: queue\n    run_ended: ${runEnded}\n`
      );
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    const packResult = async (exitCode: 0 | 1) => {
      write.mockClear();
      expect(await validateWorkflowsCommand(validationCwd, undefined, true)).toBe(exitCode);
      const { results } = JSON.parse(String(write.mock.calls[0]?.[0])) as {
        results: validator.WorkflowValidationResult[];
      };
      return results.find(r => r.workflowName === 'kit: .pack/pack.yaml');
    };
    try {
      await declare('{ workflow: land, outcome: moved }');
      expect((await packResult(1))?.issues).toEqual([
        expect.objectContaining({
          level: 'error',
          field: 'pack_bindings',
          message:
            "Binding 'land-after-land' (outcome 'moved'): binding starts 'land', the workflow whose end fires it: each run that completes with 'moved' starts another on the same item",
          hint: expect.stringContaining('run_ended.linked'),
        }),
      ]);
      await declare(
        '{ workflow: land, outcome: moved, linked: { kind: depends_on, holder: from } }'
      );
      expect(await packResult(0)).toBeUndefined();
    } finally {
      write.mockRestore();
    }
  });

  test('warns about a workflow file directly in a declared pack folder, whatever name is given', async () => {
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({
      workflows: [projectWorkflow({ name: 'hello', nodes: [{ id: 'run', bash: 'true' }] })],
      errors: [],
    });
    const home = join(validationCwd, 'home');
    const loose = async (workflows: string, pack: string, declared: boolean) => {
      await mkdir(join(workflows, pack, '.pack'), { recursive: true });
      await writeFile(join(workflows, pack, 'hello.yaml'), 'name: hello\n');
      if (declared) await writeFile(join(workflows, pack, '.pack', 'pack.yaml'), '');
    };
    await loose(join(validationCwd, '.archon', 'workflows'), 'mornings', true);
    await loose(join(validationCwd, '.archon', 'workflows'), 'team', false);
    await loose(join(home, 'workflows'), 'evenings', true);
    const originalHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = home;
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      expect(await validateWorkflowsCommand(validationCwd, 'hello', true)).toBe(0);
      const { results } = JSON.parse(String(write.mock.calls[0]?.[0])) as {
        results: validator.WorkflowValidationResult[];
      };
      const layout = results.filter(r => r.issues.some(issue => issue.field === 'pack_layout'));
      expect(layout.map(r => [r.workflowName, r.issues.map(issue => issue.level)])).toEqual([
        ['evenings/', ['warning']],
        ['mornings/', ['warning']],
      ]);
    } finally {
      write.mockRestore();
      if (originalHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = originalHome;
    }
  });

  test('reports a workflow file that a pack with a manifest does not load, by name and without one', async () => {
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({
      workflows: [projectWorkflow({ name: 'inner2', nodes: [{ id: 'run', bash: 'true' }] })],
      errors: [],
    });
    const packDir = join(validationCwd, '.archon', 'workflows', 'inst');
    const workflow = (name: string) =>
      `name: ${name}\ndescription: d\nnodes:\n  - id: run\n    bash: 'true'\n`;
    await mkdir(join(packDir, 'inner'), { recursive: true });
    await writeFile(
      join(packDir, 'archon-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'workflow-pack',
        name: 'inst',
        description: 'd',
        entrypoints: { inner2: 'inner/inner2.yaml' },
      })
    );
    await writeFile(join(packDir, 'inner', 'inner2.yaml'), workflow('inner2'));
    await writeFile(join(packDir, 'loose2.yaml'), workflow('loose2'));
    const file = join(packDir, 'loose2.yaml');
    const target = join(packDir, 'loose2', 'loose2.yaml');
    const originalHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = join(validationCwd, 'home');
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    const validate = (name?: string, source?: string) =>
      validateWorkflowsCommand(validationCwd, name, true, process.env, validationCwd, source);
    try {
      const refusal = await validate('loose2').then(
        () => undefined,
        (error: { refusal: { code: string; message: string } }) => error.refusal
      );
      expect(refusal?.code).toBe('unknown_workflow');
      expect(refusal?.message).toContain(file);
      expect(refusal?.message).toContain(target);

      for (const source of [undefined, packDir]) {
        write.mockClear();
        expect(await validate(undefined, source)).toBe(0);
        const { results } = JSON.parse(String(write.mock.calls[0]?.[0])) as {
          results: validator.WorkflowValidationResult[];
        };
        const layout = results
          .flatMap(result => result.issues)
          .filter(issue => issue.field === 'pack_layout');
        expect(layout.map(issue => issue.level)).toEqual(['warning']);
        expect(layout[0]?.message).toContain(file);
        expect(layout[0]?.hint).toContain(target);
      }
    } finally {
      write.mockRestore();
      if (originalHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = originalHome;
    }
  });

  test('rejects bundled @custom model refs via discovered source', async () => {
    mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({
      workflows: [
        makeTestWorkflowWithSource(
          {
            name: 'bad-bundled',
            model: '@custom',
            nodes: [{ id: 'step1', prompt: 'hello' }],
          },
          'bundled'
        ),
      ],
      errors: [],
    });

    const exitCode = await validateWorkflowsCommand('/tmp/repo', 'bad-bundled');

    expect(exitCode).toBe(1);
    expect(JSON.stringify(mockConsoleLog.mock.calls)).toContain('@custom');
  });

  test("without a name, judges the project's and the home's workflows, not bundled or installed ones", async () => {
    const broken = (name: string, source: 'global' | 'bundled' | 'installed') =>
      makeTestWorkflowWithSource(
        { name, nodes: [{ id: 'step', command: 'no-such-command' }] },
        source
      );
    const own = projectWorkflow({ name: 'own', nodes: [{ id: 'run', bash: 'true' }] });
    const others = {
      workflows: [own, broken('shipped', 'bundled'), broken('acme/kit:go', 'installed')],
      errors: [
        {
          filename: 'shipped-bad.yaml',
          error: 'Bad YAML',
          errorType: 'parse_error',
          source: 'bundled',
        },
      ],
    } as const;
    mockDiscoverWorkflowsWithConfig.mockResolvedValue(others);
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    const validate = async (name?: string, all?: boolean) => {
      write.mockClear();
      const code = await validateWorkflowsCommand(
        validationCwd,
        name,
        true,
        process.env,
        validationCwd,
        undefined,
        undefined,
        all
      );
      const { results, summary } = JSON.parse(String(write.mock.calls[0]?.[0])) as {
        results: validator.WorkflowValidationResult[];
        summary: { unchecked: number };
      };
      return {
        code,
        names: results.map(result => result.workflowName).sort(),
        unchecked: summary.unchecked,
      };
    };
    try {
      expect(await validate()).toEqual({ code: 0, names: ['own'], unchecked: 3 });
      expect(await validate(undefined, true)).toEqual({
        code: 1,
        names: ['acme/kit:go', 'own', 'shipped', 'shipped-bad'],
        unchecked: 0,
      });
      expect(await validate('shipped')).toEqual({ code: 1, names: ['shipped'], unchecked: 0 });
      // The text says what was left out and how to check it.
      await validateWorkflowsCommand(validationCwd);
      expect(mockConsoleLog.mock.calls.flat().join('\n')).toMatch(/Not checked: 3 .*--all/);

      mockDiscoverWorkflowsWithConfig.mockResolvedValue({
        ...others,
        workflows: [...others.workflows, broken('home', 'global')],
      });
      expect(await validate()).toEqual({ code: 1, names: ['home', 'own'], unchecked: 3 });
    } finally {
      write.mockRestore();
    }
  });

  test("without a name, still judges the project's settings for a bundled pack, once", async () => {
    const stages = ['plan', 'build'].map(name => {
      const entry = makeTestWorkflowWithSource(
        { name, nodes: [{ id: 'run', bash: 'true' }] },
        'bundled'
      );
      entry.workflow.pack = {
        key: 'example',
        workflow: name,
        source: 'bundled',
        settings: {
          ci: { type: 'enum', values: ['forge', 'none'] },
          // The pack's own default names a file no project has.
          policy: { type: 'string', file: true, default: 'missing.md' },
        },
      };
      return entry;
    });
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({ workflows: stages, errors: [] });
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      // A project that never configured the pack is not failed by the pack's own default.
      expect(await validateWorkflowsCommand(validationCwd, undefined, true)).toBe(0);
      const path = await writePackSettings('settings:\n  ci: nonne\n  policy: ""\n');
      write.mockClear();
      expect(await validateWorkflowsCommand(validationCwd, undefined, true)).toBe(1);
      expect(JSON.parse(String(write.mock.calls[0]?.[0])).results).toEqual([
        {
          workflowName: '.archon/packs/example.yaml',
          valid: false,
          issues: [
            {
              level: 'error',
              field: 'pack_settings',
              message: expect.stringContaining(`${path}: setting 'ci'`),
            },
          ],
        },
      ]);
    } finally {
      write.mockRestore();
    }
  });

  test('case-only workflow miss suggests without selecting', async () => {
    mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({
      workflows: [projectWorkflow({ name: 'archon-review', nodes: [{ id: 'run', bash: 'true' }] })],
      errors: [],
    });
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      const refused = validateWorkflowsCommand(validationCwd, 'ARCHON-REVIEW', true);
      expect(await answered(refused)).toBe(2);
      expect(JSON.parse(String(write.mock.calls[0]?.[0]))).toEqual({
        ok: false,
        refusal: {
          code: 'unknown_workflow',
          message: "Workflow 'ARCHON-REVIEW' not found.",
          suggestions: ['archon-review'],
          available: ['archon-review'],
        },
      });
    } finally {
      write.mockRestore();
    }
  });

  test('selects only the exact workflow when case variants coexist', async () => {
    mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({
      workflows: ['archon-review', 'ARCHON-REVIEW'].map(name =>
        projectWorkflow({ name, nodes: [{ id: 'run', bash: 'true' }] })
      ),
      errors: [],
    });
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      expect(await validateWorkflowsCommand(validationCwd, 'archon-review', true)).toBe(0);
      const output = JSON.parse(String(write.mock.calls[0]?.[0]));
      expect(output.results.map((result: { workflowName: string }) => result.workflowName)).toEqual(
        ['archon-review']
      );
    } finally {
      write.mockRestore();
    }
  });

  test.each([false, true])('missing workflow output, JSON=%s', async json => {
    mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({ workflows: [], errors: [] });
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      const refused = validateWorkflowsCommand(validationCwd, 'missing', json);
      expect(await answered(refused, json)).toBe(2);
      if (json) {
        expect(JSON.parse(String(write.mock.calls[0]?.[0]))).toMatchObject({
          refusal: { code: 'unknown_workflow', suggestions: [], available: [] },
        });
        expect(mockConsoleError.mock.calls).toEqual([]);
      } else {
        expect(mockConsoleError.mock.calls).toEqual([
          ["Workflow 'missing' not found.\nAvailable workflows: "],
        ]);
        expect(write.mock.calls).toEqual([]);
      }
    } finally {
      write.mockRestore();
    }
  });

  test.each([false, true])('sorted workflow results output, JSON=%s', async json => {
    mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({
      workflows: [
        {
          ...projectWorkflow({ name: 'alpha', nodes: [{ id: 'run', bash: 'true' }] }),
          parseWarnings: ['Check this workflow'],
        },
      ],
      errors: [{ filename: 'broken.yaml', errorType: 'parse_error', error: 'Bad YAML' }],
    });
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      expect(await validateWorkflowsCommand(validationCwd, undefined, json)).toBe(1);
      if (json) {
        expect(write.mock.calls).toEqual([
          [
            `${JSON.stringify({
              checked: { checkout: validationCwd, commit: null, uncommitted: null },
              results: [
                {
                  workflowName: 'broken',
                  filename: 'broken.yaml',
                  valid: false,
                  issues: [{ level: 'error', field: 'parse_error', message: 'Bad YAML' }],
                },
                {
                  workflowName: 'alpha',
                  valid: true,
                  issues: [
                    { level: 'warning', field: 'parse_warning', message: 'Check this workflow' },
                  ],
                },
              ],
              summary: { total: 2, valid: 1, errors: 1, warnings: 1, unchecked: 0 },
            })}\n`,
          ],
        ]);
        expect(mockConsoleLog.mock.calls).toEqual([]);
      } else {
        const text = mockConsoleLog.mock.calls.flat().join('\n');
        expect(text.indexOf('Bad YAML')).toBeGreaterThan(-1);
        expect(text.indexOf('Bad YAML')).toBeLessThan(text.indexOf('Check this workflow'));
        expect(write.mock.calls).toEqual([]);
      }
    } finally {
      write.mockRestore();
    }
  });

  test('reads each config once and hands discovery roots carrying its settings', async () => {
    const source = await mkdtemp(join(tmpdir(), 'archon-cli-validate-source-'));
    const projectConfig = { assistant: 'claude', aliases: {}, tiers: {}, assistants: {} };
    mockLoadConfig.mockResolvedValue({
      ...projectConfig,
      commands: { folder: 'tools/cmds' },
      envVars: undefined,
    });
    try {
      await validateWorkflowsCommand(validationCwd);
      expect(mockLoadConfig.mock.calls).toEqual([[validationCwd]]);
      // Discovery reads its settings off the roots, so it does not load the config again.
      expect(mockDiscoverWorkflowsWithConfig.mock.calls[0]?.[2]).toMatchObject({
        project: validationCwd,
        config: { command_folder: 'tools/cmds' },
      });

      mockLoadConfig.mockClear();
      await expect(
        validateWorkflowsCommand(
          validationCwd,
          undefined,
          false,
          process.env,
          validationCwd,
          source
        )
      ).rejects.toMatchObject({
        refusal: {
          code: 'no_workflows',
          message: `no workflows found in --workflow-source ${source}`,
        },
        print: { beside: { source } },
      });
      expect(mockLoadConfig.mock.calls).toEqual([[validationCwd], [source]]);
    } finally {
      await removeTempTree(source);
    }
  });

  test('names --workflow-source and refuses a source whose only workflows are in other scopes', async () => {
    const source = await mkdtemp(join(tmpdir(), 'archon-cli-validate-source-'));
    const global = makeTestWorkflowWithSource(
      { name: 'home-only', nodes: [{ id: 'run', bash: 'true' }] },
      'global'
    );
    try {
      mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({
        workflows: [
          global,
          makeTestWorkflowWithSource(
            { name: 'staged', nodes: [{ id: 'run', bash: 'true' }] },
            'project'
          ),
        ],
        errors: [],
      });
      const args = [undefined, false, process.env, validationCwd, source] as const;
      expect(await validateWorkflowsCommand(validationCwd, ...args)).toBe(0);
      expect(mockDiscoverWorkflowsWithConfig.mock.calls[0]?.[2]?.project).toBe(source);
      const output = mockConsoleLog.mock.calls.flat().join('\n');
      expect(output).toContain(source);
      expect(output).not.toContain('home-only');

      mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({ workflows: [global], errors: [] });
      await expect(validateWorkflowsCommand(validationCwd, ...args)).rejects.toMatchObject({
        refusal: { code: 'no_workflows' },
      });
    } finally {
      await removeTempTree(source);
    }
  });

  test('reports a named resume whose source a tier moves to another provider on the consumer', async () => {
    mockLoadConfig.mockResolvedValue({
      assistant: 'claude',
      aliases: {},
      tiers: { large: { provider: 'codex', model: 'gpt-5.1' } },
      assistants: { claude: {} },
      envVars: undefined,
    });
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({
      workflows: [
        makeTestWorkflowWithSource(
          {
            name: 'resume-pair',
            nodes: [
              { id: 'a', prompt: 'Draft.', model: 'large' },
              { id: 'b', prompt: 'Review.', depends_on: ['a'], context: { resume: 'a' } },
            ],
          },
          'project'
        ),
      ],
      errors: [],
    });
    const write = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    try {
      expect(await validateWorkflowsCommand(validationCwd, 'resume-pair', true)).toBe(1);
      const output = JSON.parse(String(write.mock.calls[0]?.[0])) as {
        results: { issues: { level: string; nodeId?: string; field?: string }[] }[];
      };
      expect(
        output.results[0]?.issues
          .filter(issue => issue.level === 'error')
          .map(({ level, nodeId, field }) => ({ level, nodeId, field }))
      ).toEqual([{ level: 'error', nodeId: 'b', field: 'context' }]);
    } finally {
      write.mockRestore();
    }
  });

  test('missing default assistant fails an unqualified prompt and passes bash and script', async () => {
    mockLoadConfig.mockResolvedValue({
      assistant: undefined,
      aliases: {},
      tiers: {},
      assistants: {},
      envVars: undefined,
    });
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({
      workflows: [
        makeTestWorkflowWithSource(
          { name: 'needs-provider', nodes: [{ id: 'draft', prompt: 'Write the change.' }] },
          'project'
        ),
      ],
      errors: [],
    });

    expect(await validateWorkflowsCommand(validationCwd)).toBe(1);
    expect(mockConsoleLog.mock.calls.flat().join('\n')).toContain('draft');

    mockConsoleLog.mockClear();
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({
      workflows: [
        makeTestWorkflowWithSource(
          {
            name: 'deterministic',
            nodes: [
              { id: 'shell', bash: 'true' },
              { id: 'job', script: 'console.log(1)', runtime: 'bun' },
            ],
          },
          'project'
        ),
      ],
      errors: [],
    });

    expect(await validateWorkflowsCommand(validationCwd)).toBe(0);
  });

  afterEach(async () => {
    console.log = originalLog;
    console.error = originalError;
    await removeTempTree(validationCwd);
  });
});

describe('validateCommandsCommand output', () => {
  let logSpy: ReturnType<typeof spyOn<typeof console, 'log'>>;
  const invalid = {
    commandName: 'broken',
    valid: false,
    issues: [{ level: 'error', field: 'content', message: 'Empty command', hint: 'Add content' }],
  } satisfies validator.CommandValidationResult;
  const script = { scriptName: 'check', valid: true, issues: [] };

  beforeEach(() => {
    logSpy = spyOn(console, 'log').mockImplementation(() => {});
    spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
    spyOn(validator, 'validateCommand').mockResolvedValue(invalid);
    spyOn(validator, 'validateScript').mockResolvedValue(script);
    spyOn(validator, 'discoverAvailableCommands').mockResolvedValue([]);
    spyOn(validator, 'discoverAvailableScripts').mockResolvedValue([]);
  });
  afterEach(() => mock.restore());

  test('single-command JSON is that command alone, with nothing printed beside it', async () => {
    expect(await validateCommandsCommand('/repo', 'broken', true)).toBe(1);
    expect(stdout.writeStdout).toHaveBeenCalledWith(`${JSON.stringify(invalid)}\n`);
    expect(console.log).not.toHaveBeenCalled();
  });

  test('empty inventory JSON', async () => {
    expect(await validateCommandsCommand('/repo', undefined, true)).toBe(0);
    expect(stdout.writeStdout).toHaveBeenCalledWith(
      '{"results":[],"scripts":[],"summary":{"total":0,"valid":0,"errors":0}}\n'
    );
  });

  test.each([false, true])('mixed command and script output, JSON=%s', async json => {
    spyOn(validator, 'discoverAvailableCommands').mockResolvedValue(['broken']);
    spyOn(validator, 'discoverAvailableScripts').mockResolvedValue([
      { name: 'check', path: '/repo/.archon/scripts/check.ts', runtime: 'bun' },
    ]);
    expect(await validateCommandsCommand('/repo', undefined, json)).toBe(1);
    if (json) {
      expect(stdout.writeStdout).toHaveBeenCalledWith(
        `${JSON.stringify({ results: [invalid], scripts: [script], summary: { total: 2, valid: 1, errors: 1 } })}\n`
      );
    } else {
      const text = mockedLogLines().join('\n');
      expect(text).toContain('Empty command');
      expect(text).toContain('[script] check');
      expect(stdout.writeStdout).not.toHaveBeenCalled();
    }
  });

  function mockedLogLines(): unknown[] {
    return logSpy.mock.calls.map(args => args[0]);
  }
});

describe('validateCommandsCommand script runtime lookup', () => {
  const trackTempRoot = trackTempRoots();
  const originalPath = process.env.PATH;
  const originalArchonHome = process.env.ARCHON_HOME;
  let cwd: string;
  let bin: string;
  let processBin: string;
  let errorSpy: ReturnType<typeof spyOn<typeof console, 'error'>>;
  let writeSpy: ReturnType<typeof spyOn<typeof stdout, 'writeStdout'>>;

  beforeEach(async () => {
    cwd = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-validate-commands-')));
    bin = join(cwd, 'bin');
    processBin = join(cwd, 'process-bin');
    await mkdir(bin);
    await mkdir(processBin);
    await mkdir(join(cwd, '.archon', 'scripts'), { recursive: true });
    await writeFile(join(cwd, '.archon', 'scripts', 'check.ts'), 'console.log("ok");\n');
    // A scratch home keeps the operator's home scripts out. The process PATH is a directory
    // of its own, so a test can tell which PATH the lookup used.
    const scratchHome = join(cwd, 'home');
    await mkdir(scratchHome);
    process.env.ARCHON_HOME = scratchHome;
    process.env.PATH = processBin;
    mockLoadConfig.mockResolvedValue({
      assistant: 'claude',
      aliases: {},
      tiers: {},
      assistants: { claude: {} },
      // Relative, as a project may write it: it resolves against the run directory, which is
      // not this process's working directory.
      envVars: { PATH: 'bin' },
    });
    spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    writeSpy = spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = originalArchonHome;
    mock.restore();
  });

  async function checkScriptIssues(name?: string): Promise<validator.ValidationIssue[]> {
    expect(await validateCommandsCommand(cwd, name, true)).toBe(0);
    const output = JSON.parse(String(writeSpy.mock.calls[0]?.[0]));
    const check = output.scripts.find(
      (s: validator.ScriptValidationResult) => s.scriptName === 'check'
    );
    expect(check).toBeDefined();
    return check.issues;
  }

  async function writeBunStub(dir: string): Promise<void> {
    await writeFile(join(dir, 'bun'), '#!/bin/sh\nexit 0\n');
    await chmod(join(dir, 'bun'), 0o755);
  }

  // Windows finds a command by its extension, not a mode bit, and resolves a relative PATH
  // entry against this process's directory (see script-runtime.test.ts).
  // An empty name, as a wrapper may forward it, validates all commands and scripts too.
  test.skipIf(process.platform === 'win32').each([undefined, ''])(
    "a runtime on the project env's PATH is found (name %p)",
    async name => {
      await writeBunStub(bin);
      expect(await checkScriptIssues(name)).toEqual([]);
      // The project's merged config.
      expect(mockLoadConfig).toHaveBeenCalledWith(cwd);
    }
  );

  test.skipIf(process.platform === 'win32')(
    "a runtime only on the process PATH is warned about: the project env's PATH replaces it",
    async () => {
      await writeBunStub(processBin);
      expect(await checkScriptIssues()).toEqual([
        expect.objectContaining({
          level: 'warning',
          field: 'runtime',
          message: "Runtime 'bun' is not available on PATH",
        }),
      ]);
    }
  );

  test('a malformed config fails the command with the loader error', async () => {
    mockLoadConfig.mockRejectedValue(new Error('bad yaml'));
    await expect(validateCommandsCommand(cwd)).rejects.toThrow('bad yaml');
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

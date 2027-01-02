// @archon-test-isolated
import { describe, test, expect, afterEach } from 'bun:test';
import {
  buildRoutingRulesWithProject,
  formatWorkflowContextSection,
  buildOrchestratorSystemAppend,
  buildRunManagementSection,
  formatWorkflowSection,
  type PromptWorkflows,
  formatPausedGateSection,
  formatProjectSection,
  type LaunchChannel,
  type PromptAudience,
} from './prompt-builder';
import { join, resolve } from 'node:path';
import { operatorDeclarations } from '../operations/operator-declarations';
import type { Codebase, Conversation } from '../types';
import { mockWorkflowRun } from '../test/mocks/workflow-run';
import { CLI_WORKFLOW_SURFACE } from '@archon/workflows/deps';
import type { LimitFailure } from '@archon/workflows/node-record-reader';
import { rowNeeds } from '@archon/workflows/run-needs';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';

/** The operator's chat, and a member who is not an admin. */
const OPERATOR: PromptAudience = { member: false, mayAdmin: true };
const MEMBER: PromptAudience = { member: true, mayAdmin: false };

const invoked = (p: string): string[] => [...p.matchAll(/workflow: "([^"]+)"/g)].map(m => m[1]);

describe('buildRoutingRulesWithProject', () => {
  test.each(['tools', 'cli'] as const)('%s gives useful options when no workflow fits', channel => {
    const rules = buildRoutingRulesWithProject(channel, OPERATOR);
    expect(rules).toContain('no listed workflow fits');
    if (channel === 'cli') expect(rules).toContain('archon telemetry no-match');
    expect(rules).toContain('Do not report no match for ordinary questions');
    expect(rules).toContain('closest available option and its limits');
    expect(rules).toContain('author a workflow for repeatable work');
    expect(rules).toContain('coding agent directly for one-off work');
  });

  test('CLI launches use complete tasks, inputs and headless semantics once scoped', () => {
    const rules = buildRoutingRulesWithProject('cli', OPERATOR, 'my-project');
    expect(rules).toContain('archon workflow run --workflow <workflow> --project');
    expect(rules).toContain('--input name=value');
    expect(rules).toContain('self-contained task description');
    expect(rules).toContain('Quote every shell argument safely');
    expect(rules).toContain('headless');
    expect(rules).toContain('CLI identity');
    expect(rules).not.toContain('/invoke-workflow');
  });

  test('projectless CLI chats request selection and explicit user registration', () => {
    const rules = buildRoutingRulesWithProject('cli', OPERATOR);
    expect(rules).toContain('Before launching or managing runs, ask the user to select');
    expect(rules).toContain('Displaying a command does not execute it');
    expect(rules).toContain('Registration alone does not bind');
    expect(rules).toContain('archon project add --path');
    expect(rules).toContain('--folder');
  });

  test('the tools channel teaches the typed tools and no command line the scan would read', () => {
    for (const rules of [
      buildRoutingRulesWithProject('tools', OPERATOR),
      buildRoutingRulesWithProject('tools', OPERATOR, 'p'),
    ]) {
      expect(rules).toContain('runStart');
      expect(rules).toContain('`projectAdd`');
      expect(rules).not.toContain('/invoke-workflow');
      expect(rules).not.toContain('archon project add');
    }
  });

  test.each([
    ['tools', undefined, 'but do NOT call `runStart`'],
    ['tools', 'p', 'but do NOT call `runStart`'],
  ] as const)(
    '%s examples (project %s) invoke only the placeholder and answer questions directly',
    (channel, project, noInvoke) => {
      const rules = buildRoutingRulesWithProject(channel, OPERATOR, project);
      const routing = rules.split('## Project Setup')[0];
      expect(routing).not.toMatch(/\barchon-[\w-]+\b/);
      const [, action, question] = routing.split(/Example \((?:clear intent|ambiguous[^)]*)\):/);
      expect(invoked(action)).toEqual(['{workflow-name}']);
      expect(invoked(question)).toEqual([]);
      expect(rules).toContain(noInvoke);
    }
  );
});

test('a repository is added by its address, never cloned in the shell, which may have no access', () => {
  for (const project of [undefined, 'p']) {
    const tools = buildRoutingRulesWithProject('tools', OPERATOR, project);
    expect(tools).toContain('projectAdd(url: "https://github.com/{owner}/{repo}")');
    const cli = buildRoutingRulesWithProject('cli', OPERATOR, project);
    expect(cli).toContain('archon project add --url "{repository-url}"');
    for (const rules of [tools, cli]) expect(rules).not.toContain('git clone');
  }
});

describe('formatWorkflowContextSection', () => {
  test('returns empty string for empty results array', () => {
    expect(formatWorkflowContextSection([])).toBe('');
  });

  test('formats each result with workflowName and runId', () => {
    const result = formatWorkflowContextSection([
      { workflowName: 'implement', runId: 'abc-123', summary: 'Added auth module.' },
    ]);
    expect(result).toContain('**implement** (run: abc-123)');
    expect(result).toContain('Added auth module.');
  });

  test('formats multiple results sequentially', () => {
    const results = [
      { workflowName: 'plan', runId: 'run-1', summary: 'Plan done.' },
      { workflowName: 'implement', runId: 'run-2', summary: 'Implement done.' },
    ];
    const result = formatWorkflowContextSection(results);
    expect(result).toContain('**plan**');
    expect(result).toContain('**implement**');
  });
});

/** What the assistant is told when a start can run every one of `workflows`. */
const offering = (workflows: PromptWorkflows['workflows']): PromptWorkflows => ({
  workflows,
  notStartable: [],
});

describe('formatWorkflowSection', () => {
  test('carries deprecation guidance only for deprecated workflows', () => {
    const section = formatWorkflowSection(
      offering([
        { name: 'current', description: 'Current', nodes: [] },
        {
          name: 'legacy',
          description: 'Legacy',
          nodes: [],
          deprecated: { message: 'Use current.' },
        },
      ])
    );
    expect(section).toContain('**current**\n  Current\n  Type:');
    expect(section).toContain('**legacy**\n  Legacy\n  Deprecated: Use current.\n  Type:');
  });

  test('lists declared inputs so the agent can supply them', () => {
    const section = formatWorkflowSection(
      offering([
        {
          name: 'release',
          description: 'Release',
          nodes: [],
          inputs: {
            base_branch: { required: true, description: 'Branch to release from' },
            dry_run: { default: false },
            note: {},
            task: { required: true, from: 'message', description: 'The bug' },
          },
        },
      ])
    );
    expect(section).toContain(
      '  Inputs:\n    - base_branch (required): Branch to release from\n    - dry_run (default: false)\n    - note (optional)\n    - task (required; the message you send fills it, so do not pass it as an input too): The bug\n  Type:'
    );
  });

  test('leaves out a block with a session input, which runs only when included', () => {
    const section = formatWorkflowSection(
      offering([
        { name: 'implement', description: 'Implement', nodes: [] },
        {
          name: 'review-cycle',
          description: 'Review cycle',
          nodes: [],
          inputs: { implementor: { session: true } },
        },
      ])
    );
    expect(section).toContain('**implement**');
    expect(section).not.toContain('review-cycle');
  });

  test('names what cannot be started apart, and never claims an unreadable project has none', () => {
    const refused = { name: 'demo', reason: 'refused', message: 'Served problem.' } as const;
    const section = formatWorkflowSection({
      workflows: [{ name: 'current', description: 'Current', nodes: [] }],
      notStartable: [{ name: 'mine', reason: 'branch_only', message: 'Served reason.' }],
    });
    expect(section).toContain('**current**');
    expect(section).toContain('- mine: Served reason.');
    expect(section).not.toContain('**mine**');

    const unreadable = formatWorkflowSection({
      workflows: [],
      notStartable: [refused],
      problem: refused.message,
    });
    expect(unreadable).toContain(refused.message);
    expect(unreadable).toContain('- demo: ');
    expect(unreadable).not.toContain('No workflows available');
  });
});

describe('buildOrchestratorSystemAppend', () => {
  const makeConversation = (codebaseId: string | null): Conversation => ({
    id: 'conv-1',
    platform_type: 'web',
    platform_conversation_id: 'web-1',
    codebase_id: codebaseId,
    cwd: null,
    isolation_env_id: null,
    ai_assistant_type: 'claude',
    title: null,
    hidden: false,
    deleted_at: null,
    user_id: null,
    last_activity_at: null,
    created_at: new Date(),
    updated_at: new Date(),
  });

  const codebases: Codebase[] = [
    {
      id: 'cb-1',
      name: 'my-project',
      default_cwd: '/path/to/project',
      storage_key: null,
      ai_assistant_type: 'claude',
      repository_url: null,
      default_branch: 'main',
      kind: 'repo',
      commands: {},
      created_at: new Date(),
      updated_at: new Date(),
    },
  ];

  const workflows = offering([
    {
      name: 'assist',
      description: 'General assistance',
      nodes: [
        {
          id: 'step1',
          kind: 'agent',
          source: { kind: 'command', name: 'archon-assist' },
          depends_on: [],
        },
      ],
    },
  ]);

  test.each([
    ['tools', null],
    ['tools', 'cb-1'],
    ['cli', null],
    ['cli', 'cb-1'],
  ] as const)(
    'on the %s channel with project %s, offers /setproject only where the choice lasts',
    async (channel, codebaseId) => {
      const { projectChoice } = CLI_WORKFLOW_SURFACE;
      const render = (audience: PromptAudience): Promise<string> =>
        buildOrchestratorSystemAppend(
          makeConversation(codebaseId),
          codebases,
          workflows,
          channel,
          audience
        );
      const oneMessage = await render({ ...OPERATOR, projectChoice });
      expect(oneMessage).not.toContain('/setproject');
      expect(oneMessage.split(projectChoice)).toHaveLength(2);
      expect(await render(OPERATOR)).toContain('/setproject <name>');
    }
  );

  test("names the conversation's id as the scope of its saved sessions, on every channel", async () => {
    for (const channel of ['cli', 'tools'] as const)
      for (const codebaseId of [null, 'cb-1'])
        expect(
          await buildOrchestratorSystemAppend(
            makeConversation(codebaseId),
            codebases,
            workflows,
            channel,
            OPERATOR
          )
        ).toContain("This conversation's id is `conv-1`. It is the `scope`");
  });

  test("teaches resetting every scope only to the operator, and tells a member's assistant it acts as the member", async () => {
    for (const channel of ['cli', 'tools'] as const) {
      const every = 'Reset every scope';
      const operator = await buildOrchestratorSystemAppend(
        makeConversation('cb-1'),
        codebases,
        workflows,
        channel,
        OPERATOR
      );
      const member = await buildOrchestratorSystemAppend(
        makeConversation('cb-1'),
        codebases,
        workflows,
        channel,
        MEMBER
      );
      expect(operator).toContain(every);
      expect(operator).not.toContain('## Acting for This User');
      expect(member).not.toContain(every);
      expect(member).toContain('acts as the user you are chatting with');
      // The CLI refuses `telemetry` under a turn credential, and a member's launch runs as them.
      expect(member).not.toContain('archon telemetry');
      expect(member).not.toContain('CLI identity');
      if (channel === 'cli') {
        expect(operator).toContain('archon telemetry no-match');
        expect(member).toContain('Detached launches are headless: they run as the user');
      }
    }
  });

  test('teaches a project operation only to whom its declared permission admits', async () => {
    const adminOnly = Object.values(operatorDeclarations).filter(d => d.permission === 'admin');
    const taught = [
      operatorDeclarations.projectAdd,
      operatorDeclarations.projectMove,
      operatorDeclarations.projectRemove,
    ];
    const admin: PromptAudience = { member: true, mayAdmin: true };
    for (const channel of ['cli', 'tools'] as const)
      for (const codebaseId of [null, 'cb-1']) {
        const prompt = (audience: PromptAudience, projects = codebases): Promise<string> =>
          buildOrchestratorSystemAppend(
            makeConversation(codebaseId),
            projects,
            workflows,
            channel,
            audience
          );
        const spelled = (d: (typeof taught)[number]): string =>
          channel === 'cli' ? `archon ${d.cli.command.join(' ')}` : `\`${d.name}\``;
        const member = await prompt(MEMBER);
        for (const d of adminOnly) {
          expect(member).not.toContain(`archon ${d.cli.command.join(' ')}`);
          expect(member).not.toContain(`\`${d.name}\``);
        }
        expect(member).toContain('To register, move or remove a project, the user needs an admin.');
        expect(await prompt(MEMBER, [])).toContain('Registering one needs an admin.');
        for (const audience of [admin, OPERATOR]) {
          const allowed = await prompt(audience);
          for (const d of taught) expect(allowed).toContain(spelled(d));
          expect(allowed).not.toContain('the user needs an admin.');
        }
      }
  });

  test("teaches a member whose shell acts as the operator only what each call's actor may run", async () => {
    const singleUserMember: PromptAudience = { member: false, mayAdmin: false };
    for (const codebaseId of [null, 'cb-1']) {
      const prompt = (channel: 'cli' | 'tools', projects = codebases): Promise<string> =>
        buildOrchestratorSystemAppend(
          makeConversation(codebaseId),
          projects,
          workflows,
          channel,
          singleUserMember
        );
      // The tools run as the sender, whom the table refuses.
      const tools = await prompt('tools');
      for (const refused of ['`projectAdd`', '`projectMove`', '`projectRemove`'])
        expect(tools).not.toContain(refused);
      expect(tools).toContain('To register, move or remove a project, the user needs an admin.');
      expect(await prompt('tools', [])).toContain('Registering one needs an admin.');

      // The commands run as the operator.
      const cli = await prompt('cli');
      expect(cli).toContain('archon project add');
      expect(cli).toContain('archon project move');
      expect(cli).toContain('archon project remove');
      expect(cli).not.toContain('the user needs an admin.');
      expect(await prompt('cli', [])).not.toContain('Registering one needs an admin.');
    }
  });

  test('returns orchestrator prompt when no codebase is scoped', async () => {
    const result = await buildOrchestratorSystemAppend(
      makeConversation(null),
      codebases,
      workflows,
      'cli',
      OPERATOR
    );
    expect(result).toContain('# Archon Orchestrator');
    expect(result).toContain('## Registered Projects');
    expect(result).toContain('my-project');
  });

  test('returns project-scoped prompt when codebase is scoped', async () => {
    const result = await buildOrchestratorSystemAppend(
      makeConversation('cb-1'),
      codebases,
      workflows,
      'cli',
      OPERATOR
    );
    expect(result).toContain('# Archon Orchestrator');
    expect(result).toContain('## Active Project');
    expect(result).toContain('my-project');
  });

  test('falls back to orchestrator prompt when codebase_id does not match', async () => {
    const result = await buildOrchestratorSystemAppend(
      makeConversation('nonexistent'),
      codebases,
      workflows,
      'cli',
      OPERATOR
    );
    expect(result).toContain('## Registered Projects');
  });

  test('includes CLI management exactly once only for a resolved scoped project', async () => {
    const scoped = await buildOrchestratorSystemAppend(
      makeConversation('cb-1'),
      codebases,
      workflows,
      'cli',
      OPERATOR
    );
    const unscoped = await buildOrchestratorSystemAppend(
      makeConversation(null),
      codebases,
      workflows,
      'cli',
      OPERATOR
    );
    expect(scoped.split('## Managing Workflow Runs')).toHaveLength(2);
    expect(scoped).toContain('--chat-project-id "cb-1"');
    const native = await buildOrchestratorSystemAppend(
      makeConversation('cb-1'),
      codebases,
      workflows,
      'tools',
      OPERATOR
    );
    const missing = await buildOrchestratorSystemAppend(
      makeConversation('missing'),
      codebases,
      workflows,
      'cli',
      OPERATOR
    );
    expect(native).not.toContain('## Managing Workflow Runs');
    expect(missing).not.toContain('## Managing Workflow Runs');
    expect(unscoped).not.toContain('## Managing Workflow Runs');
  });
});

const app: Codebase = {
  id: 'cb-1',
  name: 'app',
  default_cwd: '/app',
  storage_key: null,
  ai_assistant_type: null,
  repository_url: 'https://user:synthetic-secret@git.example/acme/app',
  default_branch: null,
  kind: 'repo',
  commands: {},
  created_at: new Date(),
  updated_at: new Date(),
};

test('a stored path that is not absolute reaches the prompt as its repair, not as a directory', () => {
  const section = formatProjectSection({ ...app, default_cwd: 'code/app' });
  expect(section).toContain('archon project move --project app');
  expect(section).not.toContain('- Directory:');
});

test('the prompt shows a project address without its credential', () => {
  const section = formatProjectSection(app);
  expect(section).toContain('git.example/acme/app');
  expect(section).not.toContain('synthetic-secret');
});

describe('workspaces root in the prompt', () => {
  const envKeys = ['ARCHON_HOME', 'ARCHON_DOCKER', 'WORKSPACE_PATH'] as const;
  const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));

  afterEach(() => {
    for (const key of envKeys) {
      const value = savedEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const codebase: Codebase = {
    id: 'cb-1',
    name: 'my-project',
    default_cwd: '/path/to/project',
    storage_key: null,
    ai_assistant_type: 'claude',
    repository_url: null,
    default_branch: 'main',
    kind: 'repo',
    commands: {},
    created_at: new Date(),
    updated_at: new Date(),
  };
  const conversation = (codebaseId: string | null): Conversation => ({
    id: 'conv-1',
    platform_type: 'web',
    platform_conversation_id: 'web-1',
    codebase_id: codebaseId,
    cwd: null,
    isolation_env_id: null,
    ai_assistant_type: 'pi',
    title: null,
    hidden: false,
    deleted_at: null,
    user_id: null,
    last_activity_at: null,
    created_at: new Date(),
    updated_at: new Date(),
  });

  const promptsFor = async (channel: LaunchChannel): Promise<string[]> => [
    await buildOrchestratorSystemAppend(
      conversation(null),
      [codebase],
      offering([]),
      channel,
      OPERATOR
    ),
    await buildOrchestratorSystemAppend(
      conversation('cb-1'),
      [codebase],
      offering([]),
      channel,
      OPERATOR
    ),
  ];

  test.each([
    {
      install: 'custom ARCHON_HOME',
      env: { ARCHON_HOME: resolve('/srv', 'archon-data') },
      root: join(resolve('/srv', 'archon-data'), 'workspaces'),
    },
    { install: 'Docker', env: { ARCHON_DOCKER: 'true' }, root: join('/.archon', 'workspaces') },
    {
      install: 'ARCHON_HOME with a space',
      env: { ARCHON_HOME: resolve('/srv', 'archon data') },
      root: join(resolve('/srv', 'archon data'), 'workspaces'),
    },
  ])('$install: every prompt names the runtime root', async ({ env, root }) => {
    for (const key of envKeys) delete process.env[key];
    Object.assign(process.env, env);

    const commandPrompts = await promptsFor('cli');
    const toolPrompts = await promptsFor('tools');
    for (const prompt of [...commandPrompts, ...toolPrompts, buildRunManagementSection()]) {
      expect(prompt).toContain(`${root}/`);
      expect(prompt).not.toContain('~/.archon/workspaces');
      expect(prompt).not.toContain('/home/user/.archon');
    }
    for (const prompt of [...commandPrompts, ...toolPrompts]) {
      expect(prompt).toContain(`Your working directory is ${root}/`);
      expect(prompt).toContain('Use the name returned by registration');
    }
  });
});

test('says which read finds a run, and names it in place of a shell command', () => {
  const tools = buildRoutingRulesWithProject('tools', OPERATOR, 'app');
  for (const read of ['itemList', 'itemGet', 'runList', 'runGet', 'attentionFeed'])
    expect(tools).toContain(`- \`${read}\`: `);
  expect(tools).toContain('look it up with `runList`');
  expect(tools).toContain('Before you resume a run, read it with `runGet`');
  expect(tools).not.toContain('archon workflow runs');
  expect(tools).not.toContain('archon workflow get');

  // The CLI's commands for them are told without `--chat-project-id`, which they refuse.
  expect(buildRunManagementSection('cb-1')).toContain(
    'Add `--chat-project-id "cb-1"` to `workflow status` so'
  );
  expect(buildRunManagementSection('cb-1')).toContain(
    '- `archon workflow runs --project "cb-1" [--json]`'
  );
});

describe('buildRunManagementSection', () => {
  test('lists the run-management verbs and the --json hint', () => {
    const section = buildRunManagementSection();
    expect(section).toContain('## Managing Workflow Runs');
    for (const verb of [
      'archon workflow runs',
      'archon workflow get',
      'archon workflow status',
      'archon workflow run',
      'archon workflow answer --ref',
      'archon workflow attention',
      'archon workflow resume',
      'archon workflow cancel',
      'archon workflow abandon',
    ]) {
      expect(section).toContain(verb);
    }
    expect(section).toContain('--json');
    expect(section).toContain('--no-follow');
    expect(section).toContain('its process is stopped first');
    expect(section).toContain('discard a run whose owner is gone');
  });

  test('scopes CLI operations to registered repo and folder directories', () => {
    const section = buildRunManagementSection();
    expect(section).toContain('registered project directory (repo or folder)');
    expect(section).toContain('not the projectless workspace');
    expect(section).toContain('do not use `--all`');
    expect(section).toContain('/setproject <name>');
    expect(section).not.toContain('install-wide visibility');
  });

  test('warns that an answer the command does not continue is stranded until resumed', () => {
    const section = buildRunManagementSection();
    expect(section).toContain('stranded');
    expect(section).toContain('archon workflow resume');
  });
});

describe('formatPausedGateSection', () => {
  /** A paused run with `metadata`, and what its row says it needs. */
  const pausedRun = (metadata: Record<string, unknown>) => {
    const run: WorkflowRun = {
      ...mockWorkflowRun,
      id: 'run-abc',
      workflow_name: 'prd',
      status: 'paused',
      metadata,
    };
    return { run, needs: rowNeeds(run) };
  };
  const attentionWait = (over: Record<string, unknown> = {}) => ({
    wait: {
      owner: 'node',
      nodeId: 'ask',
      kind: 'attention',
      waitingSince: '2026-08-28T10:00:00.000Z',
      message: 'Ship it?',
      pauseId: 'pause-1',
      form: 'approval',
      ...over,
    },
  });

  test('tells the agent how to answer an attention wait in its form', () => {
    const section = formatPausedGateSection(pausedRun(attentionWait()));

    expect(section).toContain('## Paused, needs attention');
    expect(section).toContain("in the 'approval' form");
    expect(section).toContain(
      'approve: `archon workflow answer --ref run-abc:pause-1 --choose approve [--text <text>]`'
    );
    expect(section).toContain(
      'reject: `archon workflow answer --ref run-abc:pause-1 --choose reject [--text <text>]`'
    );
    expect(section).not.toContain('archon workflow resume');
  });

  test('names no tool, so the section stays usable by every provider', () => {
    // Claude/Codex/Pi answer through the `attentionAnswer` tool; OpenCode/Copilot through
    // the CLI section. Naming either here advertises the wrong route to half the
    // providers. The commands the user can type themselves are named.
    const section = formatPausedGateSection(pausedRun(attentionWait()));

    expect(section).not.toContain('attentionAnswer');
    expect(section).not.toContain('--chat-project-id');
  });

  test('quotes a multi-line message as a single block', () => {
    const section = formatPausedGateSection(
      pausedRun(attentionWait({ message: 'Line one\nLine two' }))
    );

    expect(section).toContain('> Line one\n> Line two');
  });

  test('gives the agent the surface spelling of the explicit commands', () => {
    const section = formatPausedGateSection({
      ...pausedRun(attentionWait()),
      surface: { formatWorkflowCommand: command => `/runs ${command}` },
    });

    expect(section).toContain(
      '`/runs answer --ref run-abc:pause-1 --choose approve [--text <text>]`'
    );
    expect(section.replaceAll('/runs ', '')).not.toContain('/workflow ');
  });

  test('returns nothing for an answered wait awaiting its continuation', () => {
    // An answered wait is waiting on the machine, not on a human: offering it to the
    // agent invites a second answer the operations reject.
    expect(
      formatPausedGateSection(
        pausedRun(attentionWait({ answer: { decision: 'approve', text: '' } }))
      )
    ).toBe('');
  });

  const quotaWait = {
    wait: {
      owner: 'node',
      nodeId: 'implement',
      kind: 'quota',
      pauseId: 'limit-1',
      waitingSince: '2026-08-28T10:00:00.000Z',
      resumeAt: '2026-08-28T12:00:00.000Z',
    },
  };

  const gaveUpOn = (reason: object) => ({
    ...quotaWait,
    continuation_given_up: {
      ...reason,
      at: '2026-08-28T13:00:00.000Z',
      attempts: 3,
      path: '/gone',
      cursor: {
        kind: 'wait',
        nodeId: 'implement',
        resumeAt: '2026-08-28T12:00:00.000Z',
        pauseId: 'limit-1',
      },
    },
  });

  test('a run a host gave up on is not a usage limit: each move is spelled for the surface', () => {
    const surface = { formatWorkflowCommand: (command: string) => `/runs ${command}` };
    const gone = formatPausedGateSection({
      ...pausedRun(gaveUpOn({ reason: 'checkout_gone' })),
      surface,
    });
    expect(gone).toContain('nothing you can answer');
    expect(gone).toContain('so no host resumes it');
    expect(gone).toContain('Abandon: `/runs abandon --run run-abc`');
    expect(gone).not.toContain('tries again');
    expect(gone).not.toContain('resume --run');

    const unreadSource = formatPausedGateSection({ ...pausedRun(gaveUpOn({})), surface });
    expect(unreadSource).toContain('with /runs resume --run run-abc');
    expect(unreadSource).not.toContain('archon workflow');
  });

  test('says nothing for a `wait:` pause — the clock owns it, not a person', () => {
    const section = formatPausedGateSection(
      pausedRun({
        wait: {
          owner: 'node',
          nodeId: 'hold',
          kind: 'time',
          waitingSince: '2026-08-28T10:00:00.000Z',
          resumeAt: '2026-08-28T11:00:00.000Z',
        },
      })
    );

    expect(section).toBe('');
  });

  test('points at the child run when the pause belongs to a sub-run', () => {
    const section = formatPausedGateSection(
      pausedRun({
        wait: {
          owner: 'node',
          nodeId: 'child',
          kind: 'children',
          pauseId: 'child-1',
          waitingSince: '2026-08-28T10:00:00.000Z',
          childRunIds: ['kid'],
        },
      })
    );

    expect(section).toContain('kid');
    expect(section).toContain('nothing you can answer');
  });

  test.each([
    [
      'an approval gate an older version paused at',
      { approval: { nodeId: 'review', message: 'Approve?' } },
    ],
    ['a wait an older version recorded without a pause id', attentionWait({ pauseId: undefined })],
  ])('offers only abandon for %s', (_name, metadata) => {
    const section = formatPausedGateSection(pausedRun(JSON.parse(JSON.stringify(metadata))));

    expect(section).toContain('## Paused run');
    expect(section).toContain('archon workflow abandon --run run-abc');
    expect(section).not.toContain('archon workflow resume');
    expect(section).not.toContain('--choose');
  });

  test('asks for a look and offers resume or abandon when nothing is recorded', () => {
    const section = formatPausedGateSection(pausedRun({}));

    expect(section).toContain('Needs a look');
    expect(section).toContain('archon workflow resume --run run-abc');
    expect(section).toContain('archon workflow abandon --run run-abc');
    expect(section).not.toContain('--choose');
  });

  test("a usage limit on the provider's own login gives the store step, the switch, resume and abandon", () => {
    const { run, needs } = pausedRun(quotaWait);
    const limit: LimitFailure = {
      provider: 'claude',
      credential: { vendor: 'anthropic', source: 'native' },
    };
    const [item] = needs.items;
    if (item?.kind !== 'usage_limit') throw new Error('Missing usage-limit item');
    const section = formatPausedGateSection({
      run,
      needs: { ...needs, items: [{ ...item, ...limit }] },
    });

    expect(section).toContain("on the provider's own anthropic login at 'implement'");
    expect(section).toContain('archon ai key set anthropic --name <name>');
    expect(section).toContain('archon credential use --vendor anthropic --name <name>');
    expect(section).toContain('archon workflow resume --run run-abc');
    expect(section).toContain('archon workflow abandon --run run-abc');
  });

  test('a usage limit whose failure recorded no credential offers no switch', () => {
    const section = formatPausedGateSection(pausedRun(quotaWait));

    expect(section).toContain('2026-08-28T12:00:00.000Z');
    expect(section).not.toContain('archon credential use');
    expect(section).toContain('archon workflow resume --run run-abc');
    expect(section).toContain('archon workflow abandon --run run-abc');
  });
});

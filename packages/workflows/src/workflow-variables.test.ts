import { describe, it, expect } from 'bun:test';

import {
  substituteWorkflowVariables,
  retiredVariableProblem,
  runWithNodeScratch,
  runWithPackDir,
  runWithRunScope,
  type RunScope,
} from './workflow-variables';
import { OUTPUT_REF_SOURCE, templateToken } from './output-ref';
import { makeInputScope } from './test-utils';
import { buildExecNodeEnvironment, EXEC_NODE_ENVIRONMENT_NAMES } from './exec-environment';
import {
  USER_CONTROLLED_VARIABLES,
  type UserControlledVariableContext,
} from './user-controlled-variables';

const runScope = (values: Partial<RunScope>): RunScope => ({
  adoptedRunDir: undefined,
  repository: '',
  startCommit: null,
  ...values,
});

describe('user-controlled runtime variable delivery', () => {
  for (const populated of [true, false]) {
    it(`preserves every declared variable across prompt and env delivery with ${populated ? 'populated' : 'absent optional'} values`, () => {
      const literal = '\n"\' $USER_MESSAGE $CONTEXT $INPUTS.plan $& $$ $(echo inert); `echo inert`';
      const value = (prefix: string): string => (populated ? `${prefix}${literal}` : '');
      const values: UserControlledVariableContext = populated
        ? {
            userMessage: `message${literal}`,
            loopPrevOutput: `previous${literal}`,
          }
        : { userMessage: '' };
      const env = buildExecNodeEnvironment({
        artifactsDir: '/artifacts',
        stateDir: '/state',
        logDir: '/logs',
        workflowId: 'run-1',
        baseBranch: 'dev',
        ...values,
        loopPrevOutput: values.loopPrevOutput ?? '',
        typedArtifactsFile: '/listing.json',
        nodeOutcomesFile: '/outcomes.json',
        nodeExecution: null,
        inputEnvKeys: [],
      });
      const names = USER_CONTROLLED_VARIABLES.flatMap(group => group.names);
      const template = names.map(name => `$${name}`).join(' | ');
      const substitute = (shellSafe: boolean) =>
        substituteWorkflowVariables(
          template,
          'run-1',
          values.userMessage,
          '/artifacts',
          'dev',
          'docs/',
          values.loopPrevOutput,
          { shellSafe }
        );

      for (const group of USER_CONTROLLED_VARIABLES) {
        for (const name of group.names) {
          expect(env[name]).toBe(values[group.source] ?? '');
          expect(EXEC_NODE_ENVIRONMENT_NAMES.has(name)).toBe(true);
        }
      }
      expect(substitute(false)).toBe(names.map(name => env[name]).join(' | '));
      expect(substitute(true)).toBe(template);
      expect(env).toEqual({
        ARTIFACTS_DIR: '/artifacts',
        STATE_DIR: '/state',
        LOG_DIR: '/logs',
        ADOPTED_RUN_DIR: '',
        PACK_DIR: '',
        NODE_SCRATCH_DIR: '',
        WORKFLOW_ID: 'run-1',
        BASE_BRANCH: 'dev',
        RUN_START_COMMIT: '',
        USER_MESSAGE: value('message'),
        ARGUMENTS: value('message'),
        LOOP_PREV_OUTPUT: value('previous'),
        TYPED_ARTIFACTS_FILE: '/listing.json',
        NODE_OUTCOMES_FILE: '/outcomes.json',
        ARCHON_RUN_REPOSITORY: '',
        ARCHON_NODE_EXECUTION: '',
        ARCHON_AGENT_SHELL: '',
        ARCHON_ENV_FILES: '{}',
        ARCHON_RUN_ENV_KEYS: JSON.stringify(Object.keys(env)),
      });
    });
  }
});

describe('substituteWorkflowVariables', () => {
  it('retains prefix matching for ordinary user variables', () => {
    const prompt = substituteWorkflowVariables(
      '$USER_MESSAGE_SUFFIX $ARGUMENTS_SUFFIX $LOOP_PREV_OUTPUT_SUFFIX',
      'run-1',
      'message',
      '/tmp',
      'main',
      'docs/',
      'previous'
    );
    expect(prompt).toBe('message_SUFFIX message_SUFFIX previous_SUFFIX');
  });

  it('replaces $NODE_SCRATCH_DIR with the node scope directory', async () => {
    const prompt = await runWithNodeScratch('/scope/dir', async () =>
      substituteWorkflowVariables(
        'Work in $NODE_SCRATCH_DIR/wt',
        'run-1',
        'm',
        '/tmp',
        'main',
        'docs/'
      )
    );
    expect(prompt).toBe('Work in /scope/dir/wt');
  });

  it('replaces $WORKFLOW_ID with the run ID', () => {
    const prompt = substituteWorkflowVariables(
      'Run ID: $WORKFLOW_ID',
      'run-123',
      'hello',
      '/tmp/artifacts',
      'main',
      'docs/'
    );
    expect(prompt).toBe('Run ID: run-123');
  });

  it('replaces $ARTIFACTS_DIR with the resolved path', () => {
    const prompt = substituteWorkflowVariables(
      'Save to $ARTIFACTS_DIR/output.txt',
      'run-1',
      'msg',
      '/tmp/artifacts/runs/run-1',
      'main',
      'docs/'
    );
    expect(prompt).toBe('Save to /tmp/artifacts/runs/run-1/output.txt');
  });

  it('replaces $STATE_DIR with the resolved state directory', () => {
    const prompt = substituteWorkflowVariables(
      'Read $STATE_DIR/triage-state.json',
      'run-1',
      'msg',
      '/tmp/artifacts',
      'main',
      'docs/',
      undefined,
      { stateDir: '/home/u/.archon/workspaces/acme/widget/state' }
    );
    expect(prompt).toBe('Read /home/u/.archon/workspaces/acme/widget/state/triage-state.json');
  });

  it('replaces $STATE_DIR even under shellSafe (engine-controlled, like $ARTIFACTS_DIR)', () => {
    const prompt = substituteWorkflowVariables(
      'cat "$STATE_DIR/pr-state.json"',
      'run-1',
      'msg',
      '/tmp/artifacts',
      'main',
      'docs/',
      undefined,
      { shellSafe: true, stateDir: '/state/root' }
    );
    expect(prompt).toBe('cat "/state/root/pr-state.json"');
  });

  // $ADOPTED_RUN_DIR (#2747): resolves only under an explicit adoption; a run
  // that references it without one throws instead of substituting empty.
  it('replaces $ADOPTED_RUN_DIR with the adopted run artifact directory', async () => {
    const prompt = await runWithRunScope(
      runScope({ adoptedRunDir: '/root/artifacts/runs/run-1' }),
      async () =>
        substituteWorkflowVariables(
          'Read $ADOPTED_RUN_DIR/report.md',
          'run-2',
          'msg',
          '/tmp/artifacts',
          'main',
          'docs/'
        )
    );
    expect(prompt).toBe('Read /root/artifacts/runs/run-1/report.md');
  });

  // A node outside a pack has no $PACK_DIR. An empty value would point a read at the
  // checkout, so the reference fails instead, in a shell body as in a prompt.
  it('throws when $PACK_DIR is referenced outside a pack', async () => {
    const substitute = (): unknown =>
      substituteWorkflowVariables(
        'cat $PACK_DIR/x',
        'run-2',
        'msg',
        '/a',
        'main',
        'docs/',
        undefined,
        { shellSafe: true }
      );
    expect(substitute).toThrow(/not loaded from a pack/);
    await runWithPackDir({ kind: 'none' }, async () => {
      expect(substitute).toThrow(/not loaded from a pack/);
    });
    // A pack the run's source does not hold is a broken source, not a workflow outside a pack.
    await runWithPackDir(
      { kind: 'unlocated', pack: { source: 'installed', key: 'acme.kit' } },
      async () => {
        expect(substitute).toThrow(
          "pack 'acme.kit' (installed) is not in this run's workflow source"
        );
      }
    );
    await runWithPackDir(
      { kind: 'dir', dir: '/packs/alpha', pack: { source: 'project', key: 'alpha' } },
      async () => {
        expect(substitute()).toBe('cat /packs/alpha/x');
      }
    );
  });

  it('throws when $ADOPTED_RUN_DIR is referenced without an adoption active', () => {
    expect(() =>
      substituteWorkflowVariables(
        'Read $ADOPTED_RUN_DIR/report.md',
        'run-2',
        'msg',
        '/tmp/artifacts',
        'main',
        'docs/'
      )
    ).toThrow(/did not adopt a prior run/);
  });

  it("delivers the run's start commit to prompts, shell bodies and the exec environment", async () => {
    const substitute = (shellSafe: boolean): string =>
      substituteWorkflowVariables(
        'git diff "$RUN_START_COMMIT"',
        'run-1',
        'msg',
        '/tmp/artifacts',
        'main',
        'docs/',
        undefined,
        { shellSafe }
      );
    const envValue = (): string | undefined =>
      buildExecNodeEnvironment({
        artifactsDir: '',
        stateDir: '',
        logDir: '',
        workflowId: '',
        baseBranch: '',
        userMessage: '',
        loopPrevOutput: '',
        typedArtifactsFile: '',
        nodeOutcomesFile: '',
        nodeExecution: null,
        inputEnvKeys: [],
      }).RUN_START_COMMIT;
    const startCommit = 'a'.repeat(40);

    await runWithRunScope(runScope({ startCommit }), async () => {
      expect(substitute(false)).toBe(`git diff "${startCommit}"`);
      expect(substitute(true)).toBe(`git diff "${startCommit}"`);
      expect(envValue()).toBe(startCommit);
    });
    await runWithRunScope(runScope({ startCommit: null }), async () => {
      expect(() => substitute(false)).toThrow();
      expect(() => substitute(true)).toThrow();
      expect(envValue()).toBe('');
    });
  });

  it("replaces $TYPED_ARTIFACTS_FILE with this invocation's listing", () => {
    const prompt = substituteWorkflowVariables(
      'Read $TYPED_ARTIFACTS_FILE',
      'run-1',
      'msg',
      '/tmp/artifacts',
      'main',
      'docs/',
      undefined,
      { typedArtifactsFile: '/tmp/artifacts/.archon/typed-artifacts/list.json' }
    );
    expect(prompt).toBe('Read /tmp/artifacts/.archon/typed-artifacts/list.json');
  });

  it('replaces $TYPED_ARTIFACTS_FILE even under shellSafe (engine-controlled)', () => {
    const prompt = substituteWorkflowVariables(
      'cat "$TYPED_ARTIFACTS_FILE"',
      'run-1',
      'msg',
      '/tmp/artifacts',
      'main',
      'docs/',
      undefined,
      { shellSafe: true, typedArtifactsFile: '/listings/l.json' }
    );
    expect(prompt).toBe('cat "/listings/l.json"');
  });

  it('throws when $TYPED_ARTIFACTS_FILE is referenced without a materialized listing', () => {
    expect(() =>
      substituteWorkflowVariables(
        'Read $TYPED_ARTIFACTS_FILE',
        'run-1',
        'msg',
        '/tmp/artifacts',
        'main',
        'docs/'
      )
    ).toThrow(/has no typed-artifact listing/);
  });

  it("replaces $NODE_OUTCOMES_FILE with this invocation's listing", () => {
    const prompt = substituteWorkflowVariables(
      'Read $NODE_OUTCOMES_FILE',
      'run-1',
      'msg',
      '/tmp/artifacts',
      'main',
      'docs/',
      undefined,
      { nodeOutcomesFile: '/tmp/artifacts/.archon/node-outcomes/o.json' }
    );
    expect(prompt).toBe('Read /tmp/artifacts/.archon/node-outcomes/o.json');
  });

  it('throws when $NODE_OUTCOMES_FILE is referenced without a materialized listing', () => {
    expect(() =>
      substituteWorkflowVariables(
        'Read $NODE_OUTCOMES_FILE',
        'run-1',
        'msg',
        '/tmp/artifacts',
        'main',
        'docs/',
        undefined,
        { typedArtifactsFile: '/listing.json' }
      )
    ).toThrow(/has no node-outcome listing/);
  });

  it('treats an explicit empty listing as a caller stating it has none (dry run)', () => {
    const prompt = substituteWorkflowVariables(
      'Read [$TYPED_ARTIFACTS_FILE]',
      'run-1',
      'msg',
      '/tmp/artifacts',
      'main',
      'docs/',
      undefined,
      { typedArtifactsFile: '' }
    );
    expect(prompt).toBe('Read []');
  });

  it('leaves the INPUTS_ variable of an input named typed_artifacts_file alone', () => {
    const prompt = substituteWorkflowVariables(
      'Use $INPUTS_TYPED_ARTIFACTS_FILE',
      'run-1',
      'msg',
      '/tmp/artifacts',
      'main',
      'docs/'
    );
    expect(prompt).toBe('Use $INPUTS_TYPED_ARTIFACTS_FILE');
  });

  it('throws when $STATE_DIR is referenced but no state dir was resolved', () => {
    expect(() =>
      substituteWorkflowVariables(
        'Write $STATE_DIR/x.json',
        'run-1',
        'msg',
        '/tmp/artifacts',
        'main',
        'docs/'
      )
    ).toThrow('$STATE_DIR is referenced but no state directory was resolved');
  });

  it('does not throw when $STATE_DIR is not referenced and no state dir is supplied', () => {
    const prompt = substituteWorkflowVariables(
      'No state reference here',
      'run-1',
      'msg',
      '/tmp/artifacts',
      'main',
      'docs/'
    );
    expect(prompt).toBe('No state reference here');
  });

  it('substitutes a known $INPUTS.<name> from options.inputs (#2470)', () => {
    const prompt = substituteWorkflowVariables(
      'Plan: $INPUTS.plan and mode $INPUTS.mode',
      'run-1',
      'msg',
      '/tmp/artifacts',
      'main',
      'docs/',
      undefined,
      { inputs: makeInputScope({ plan: 'do the thing', mode: 'fast' }) }
    );
    expect(prompt).toBe('Plan: do the thing and mode fast');
  });

  it('throws with a did-you-mean hint on an unknown $INPUTS name (#2470)', () => {
    expect(() =>
      substituteWorkflowVariables(
        'Use $INPUTS.pln',
        'run-1',
        'msg',
        '/tmp/artifacts',
        'main',
        'docs/',
        undefined,
        { inputs: makeInputScope({ plan: 'x' }) }
      )
    ).toThrow('$INPUTS.plan');
  });

  it('does NOT substitute $INPUTS under shellSafe — env delivery is the shell path (#2470/#2115)', () => {
    const prompt = substituteWorkflowVariables(
      'echo "$INPUTS.plan"',
      'run-1',
      'msg',
      '/tmp/artifacts',
      'main',
      'docs/',
      undefined,
      { shellSafe: true, inputs: makeInputScope({ plan: 'x' }) }
    );
    expect(prompt).toBe('echo "$INPUTS.plan"');
  });

  it('replaces $BASE_BRANCH with config value', () => {
    const prompt = substituteWorkflowVariables(
      'Merge into $BASE_BRANCH',
      'run-1',
      'msg',
      '/tmp',
      'develop',
      'docs/'
    );
    expect(prompt).toBe('Merge into develop');
  });

  it('throws when $BASE_BRANCH is referenced but empty', () => {
    expect(() =>
      substituteWorkflowVariables('Merge into $BASE_BRANCH', 'run-1', 'msg', '/tmp', '', 'docs/')
    ).toThrow('No base branch could be resolved');
  });

  it('does not throw when $BASE_BRANCH is not referenced and baseBranch is empty', () => {
    const prompt = substituteWorkflowVariables(
      'No branch reference here',
      'run-1',
      'msg',
      '/tmp',
      '',
      'docs/'
    );
    expect(prompt).toBe('No branch reference here');
  });

  it('replaces $USER_MESSAGE and $ARGUMENTS with user message', () => {
    const prompt = substituteWorkflowVariables(
      'Goal: $USER_MESSAGE. Args: $ARGUMENTS',
      'run-1',
      'add dark mode',
      '/tmp',
      'main',
      'docs/'
    );
    expect(prompt).toBe('Goal: add dark mode. Args: add dark mode');
  });

  it('replaces $DOCS_DIR with configured path', () => {
    const prompt = substituteWorkflowVariables(
      'Check $DOCS_DIR for changes',
      'run-1',
      'msg',
      '/tmp',
      'main',
      'packages/docs-web/src/content/docs'
    );
    expect(prompt).toBe('Check packages/docs-web/src/content/docs for changes');
  });

  it('falls back to docs/ when docsDir is empty string', () => {
    const prompt = substituteWorkflowVariables(
      'Check $DOCS_DIR for changes',
      'run-1',
      'msg',
      '/tmp',
      'main',
      ''
    );
    expect(prompt).toBe('Check docs/ for changes');
  });

  describe('names Archon no longer fills', () => {
    const fill = (template: string, options?: Parameters<typeof substituteWorkflowVariables>[7]) =>
      substituteWorkflowVariables(template, 'r', 'msg', '/a', 'main', 'docs/', undefined, options);

    it.each(['CONTEXT', 'EXTERNAL_CONTEXT', 'ISSUE_CONTEXT'])('$%s', name => {
      expect(retiredVariableProblem(`Fix this: $${name}.`)).toBe(
        `names '$${name}', which Archon no longer fills; declare a workflow input and use '$INPUTS.<name>' instead`
      );
      // A run admitted before the refusal still gets empty text.
      expect(fill(`Fix this: $${name}.`)).toBe('Fix this: .');
      expect(fill(`echo "$${name}"`, { shellSafe: true })).toBe(`echo "$${name}"`);
    });

    it('leaves longer names, and the output of a node of that name, alone', () => {
      const longer = '$CONTEXT_FILE $EXTERNAL_CONTEXT_PATH $ISSUE_CONTEXT_ID';
      expect(retiredVariableProblem(`${longer} $CONTEXT.output`)).toBeUndefined();
      expect(fill(longer)).toBe(longer);
      const output = templateToken(OUTPUT_REF_SOURCE, () => 'node text');
      expect(fill('$CONTEXT.output', { references: { before: [], after: [output] } })).toBe(
        'node text'
      );
    });
  });

  it('replaces $LOOP_PREV_OUTPUT with the previous iteration output', () => {
    const prompt = substituteWorkflowVariables(
      'Last pass said:\n$LOOP_PREV_OUTPUT',
      'run-1',
      'msg',
      '/tmp',
      'main',
      'docs/',
      'QA failed: 2 type errors in users.ts'
    );
    expect(prompt).toBe('Last pass said:\nQA failed: 2 type errors in users.ts');
  });

  it('clears $LOOP_PREV_OUTPUT when not provided (first iteration)', () => {
    const prompt = substituteWorkflowVariables(
      'Previous output: $LOOP_PREV_OUTPUT (end)',
      'run-1',
      'msg',
      '/tmp',
      'main',
      'docs/'
    );
    expect(prompt).toBe('Previous output:  (end)');
  });

  it('does not affect prompts that omit $LOOP_PREV_OUTPUT', () => {
    const prompt = substituteWorkflowVariables(
      'Plain prompt with no loop variable.',
      'run-1',
      'msg',
      '/tmp',
      'main',
      'docs/',
      'unused previous output'
    );
    expect(prompt).toBe('Plain prompt with no loop variable.');
  });

  it('skips user-controlled variables when shellSafe is true', () => {
    const prompt = substituteWorkflowVariables(
      'echo $USER_MESSAGE $ARGUMENTS $LOOP_PREV_OUTPUT $CONTEXT',
      'run-1',
      'dangerous; rm -rf /',
      '/tmp',
      'main',
      'docs/',
      'prev-output',
      { shellSafe: true }
    );
    expect(prompt).toBe('echo $USER_MESSAGE $ARGUMENTS $LOOP_PREV_OUTPUT $CONTEXT');
  });

  it('still replaces system-controlled variables when shellSafe is true', () => {
    const prompt = substituteWorkflowVariables(
      'cd $ARTIFACTS_DIR && git checkout $BASE_BRANCH # $WORKFLOW_ID $DOCS_DIR',
      'run-1',
      'msg',
      '/tmp/artifacts',
      'main',
      'docs/',
      undefined,
      { shellSafe: true }
    );
    expect(prompt).toBe('cd /tmp/artifacts && git checkout main # run-1 docs/');
  });

  it('inserts every value verbatim, never reading it as a variable or a replacement pattern', () => {
    const prompt = substituteWorkflowVariables(
      '$ARGUMENTS | $INPUTS.plan',
      'run-1',
      "msg $& $' $INPUTS.plan $CONTEXT",
      '/tmp',
      'main',
      'docs/',
      undefined,
      { inputs: makeInputScope({ plan: 'plan $ARGUMENTS $$' }) }
    );
    expect(prompt).toBe("msg $& $' $INPUTS.plan $CONTEXT | plan $ARGUMENTS $$");
  });
});

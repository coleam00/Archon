import { describe, test, expect, mock } from 'bun:test';
import {
  assertStartRequirements,
  unmetRequirement,
  WorkflowRequirementError,
  resolveTopLevelInputs,
  WorkflowMissingInputsError,
} from './workflow-requirements';
import { missingInputsText, WorkflowInputContractError } from '../workflow-inputs';

describe('unmetRequirement', () => {
  const github = { requires: ['github' as const] };
  const host = (token?: string) => ({
    isPerUserGitHubEnabled: () => true,
    getUserGithubToken: mock(async (_userId: string) => token),
  });

  test('is met by a usable connection of the user it is asked for, and by nothing else', async () => {
    const connected = host('token');
    expect(await unmetRequirement(connected, github, 'user-a')).toBeUndefined();
    expect(connected.getUserGithubToken.mock.calls).toEqual([['user-a']]);
    // The host answers undefined both for no connection and for one it cannot read.
    expect(await unmetRequirement(host(), github, 'user-a')).toBe('github');
  });

  test('refuses a start with the step that connects', async () => {
    const refused = assertStartRequirements(host(), github, 'user-a');
    await expect(refused).rejects.toBeInstanceOf(WorkflowRequirementError);
    await expect(refused).rejects.toThrow('archon auth github');
    await assertStartRequirements(host('token'), github, 'user-a');
  });

  test('reads no connection where there is nothing to check', async () => {
    const deps = host();
    expect(await unmetRequirement(deps, {}, 'user-a')).toBeUndefined();
    expect(await unmetRequirement(deps, { requires: [] }, 'user-a')).toBeUndefined();
    // A run with no user spends the server's credentials.
    expect(await unmetRequirement(deps, github, null)).toBeUndefined();
    const solo = { ...deps, isPerUserGitHubEnabled: () => false };
    expect(await unmetRequirement(solo, github, 'user-a')).toBeUndefined();
    expect(deps.getUserGithubToken).not.toHaveBeenCalled();
  });
});

describe('resolveTopLevelInputs (#2470, #2554)', () => {
  test('returns undefined with no declared inputs and nothing supplied', () => {
    expect(resolveTopLevelInputs({}, undefined, '')).toBeUndefined();
    expect(resolveTopLevelInputs({ inputs: {} }, undefined, '')).toBeUndefined();
  });

  test('passes when all declared inputs are optional or defaulted', () => {
    expect(
      resolveTopLevelInputs(
        { inputs: { a: { default: 'x' }, b: { description: 'opt' } } },
        undefined,
        ''
      )
    ).toBeUndefined();
  });

  test('returns ONLY the supplied values — declared defaults stay derived at execution', () => {
    // `style` has a default, but nothing was supplied for it, so it must not appear here:
    // persisting a derived default would freeze a snapshot of the workflow's current YAML.
    expect(
      resolveTopLevelInputs(
        { name: 'block', inputs: { diff: { required: true }, style: { default: 'strict' } } },
        { diff: 'D' },
        ''
      )
    ).toEqual({ diff: 'D' });
  });

  test('a required input that IS supplied satisfies the gate — the whole point of #2554', () => {
    expect(
      resolveTopLevelInputs(
        { name: 'block', inputs: { diff: { required: true }, plan: { required: true } } },
        { diff: 'D', plan: 'P' },
        ''
      )
    ).toEqual({ diff: 'D', plan: 'P' });
  });

  test('throws naming missing required inputs, and names the channels that can supply them', () => {
    let thrown: unknown;
    try {
      resolveTopLevelInputs(
        {
          name: 'block',
          inputs: { diff: { required: true }, plan: { required: true }, style: { default: 's' } },
        },
        undefined,
        ''
      );
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(WorkflowMissingInputsError);
    const err = thrown as WorkflowMissingInputsError;
    expect(err.missing).toEqual(['diff', 'plan']);
    expect(err.message).toContain("'diff', 'plan'");
    expect(err.message).toContain('--input');
    expect(err.message).toContain('console');
    // The framing this issue removed: a required-input workflow is NOT uncallable.
    expect(err.message).not.toContain('reusable block');
  });

  test('throws when only SOME required inputs are supplied, naming just the missing one', () => {
    let thrown: unknown;
    try {
      resolveTopLevelInputs(
        { name: 'block', inputs: { diff: { required: true }, plan: { required: true } } },
        { diff: 'D' },
        ''
      );
    } catch (err) {
      thrown = err;
    }
    expect((thrown as WorkflowMissingInputsError).missing).toEqual(['plan']);
  });

  test('rejects an undeclared key the same way a composing `with:` map is rejected', () => {
    let thrown: unknown;
    try {
      resolveTopLevelInputs({ name: 'block', inputs: { style: {} } }, { stlye: 'terse' }, '');
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(WorkflowInputContractError);
    const err = thrown as WorkflowInputContractError;
    expect(err.undeclared).toEqual(['stlye']);
    expect(err.message).toContain('stlye');
    expect(err.message).toContain('style');
  });

  test('a workflow declaring no inputs keeps Phase-1 passthrough for supplied values', () => {
    expect(resolveTopLevelInputs({ name: 'legacy' }, { anything: 'goes' }, '')).toEqual({
      anything: 'goes',
    });
  });

  test('the message fills its input, and a start without one is refused with the shared text', () => {
    const workflow = {
      name: 'fix',
      inputs: { task: { required: true, from: 'message' as const } },
    };
    expect(resolveTopLevelInputs(workflow, undefined, 'the bug')).toEqual({ task: 'the bug' });
    expect(resolveTopLevelInputs(workflow, { task: 'the bug' }, '')).toEqual({ task: 'the bug' });
    expect(() => resolveTopLevelInputs(workflow, undefined, '  ')).toThrow(
      missingInputsText(workflow, ['task'], () => '')
    );
    expect(() => resolveTopLevelInputs(workflow, { task: 'a' }, 'b')).toThrow('gives both');
  });
});

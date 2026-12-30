// @archon-test-isolated
/**
 * Unit tests for the declared-input contract module (#2470, #2554).
 *
 * These cover the two pieces every invocation surface shares: the `name=value` grammar
 * a textual channel speaks, and the structured error data that lets a surface re-shape
 * a contract violation's remediation without parsing the message string.
 */
import { describe, test, expect } from 'bun:test';
import {
  parseInputAssignments,
  resolveDeclaredInputs,
  defaultRunInputs,
  missingInputsText,
  resolveCallerInputs,
  suppliedWithMessage,
  WorkflowInputContractError,
  type StartMessage,
} from './workflow-inputs';

describe('parseInputAssignments (#2554)', () => {
  test('parses one assignment per entry', () => {
    expect(parseInputAssignments(['scope=api', 'style=terse'])).toEqual({
      scope: 'api',
      style: 'terse',
    });
  });

  test('splits on the FIRST = so a value may contain =', () => {
    expect(parseInputAssignments(['query=a=b=c'])).toEqual({ query: 'a=b=c' });
  });

  test('accepts an empty value as a deliberate empty string', () => {
    expect(parseInputAssignments(['scope='])).toEqual({ scope: '' });
  });

  test('accepts hyphens and underscores in a name, matching the shared grammar', () => {
    expect(parseInputAssignments(['base-branch=dev', '_internal=1'])).toEqual({
      'base-branch': 'dev',
      _internal: '1',
    });
  });

  test('returns an empty map for no assignments', () => {
    expect(parseInputAssignments([])).toEqual({});
  });

  test('rejects an entry with no = by position without echoing it', () => {
    const parse = () => parseInputAssignments(['scope=api', 'hunter2']);
    expect(parse).toThrow(WorkflowInputContractError);
    expect(parse).toThrow(/position 2/);
    expect(parse).toThrow(/expected 'name=value'/);
    expect(parse).not.toThrow(/hunter2/);
  });

  test('uses the path grammar without echoing an entry with no =', () => {
    const parse = () => parseInputAssignments(['hunter2'], 'path');
    expect(parse).toThrow(/position 1/);
    expect(parse).toThrow(/expected 'name=path'/);
    expect(parse).not.toThrow(/hunter2/);
  });

  test('rejects a name that is not a valid input name', () => {
    // Leading digit and a dot are both outside INPUT_NAME_PATTERN.
    expect(() => parseInputAssignments(['1scope=api'])).toThrow(/Invalid input name/);
    expect(() => parseInputAssignments(['my.key=api'])).toThrow(/Invalid input name/);
    expect(() => parseInputAssignments(['=api'])).toThrow(/Invalid input name/);
  });

  test('never echoes the value back in a bad-name error', () => {
    // The message reaches the user's terminal; the name identifies the flag to fix,
    // while the value after `=` is user content and often a secret.
    expect(() => parseInputAssignments(['1bad=hunter2'])).toThrow(/'1bad'/);
    expect(() => parseInputAssignments(['1bad=hunter2'])).not.toThrow(/hunter2/);
  });

  test('rejects a duplicate name rather than silently taking the last', () => {
    expect(() => parseInputAssignments(['scope=api', 'scope=web'])).toThrow(
      /Duplicate input 'scope'/
    );
  });
});

describe('resolveDeclaredInputs structured error data (#2554)', () => {
  test('carries the undeclared names on the error', () => {
    let caught: unknown;
    try {
      resolveDeclaredInputs({ stlye: 'x' }, { style: {} }, "Node 'n'", 'block');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(WorkflowInputContractError);
    const err = caught as WorkflowInputContractError;
    expect(err.undeclared).toEqual(['stlye']);
    expect(err.missingRequired).toEqual([]);
  });

  test('carries the missing required names on the error', () => {
    let caught: unknown;
    try {
      resolveDeclaredInputs({}, { diff: { required: true }, scope: { required: true } }, 'C', 'b');
    } catch (err) {
      caught = err;
    }
    const err = caught as WorkflowInputContractError;
    expect(err.missingRequired.slice().sort()).toEqual(['diff', 'scope']);
    expect(err.undeclared).toEqual([]);
  });

  test('a grammar error carries neither list', () => {
    let caught: unknown;
    try {
      parseInputAssignments(['nope']);
    } catch (err) {
      caught = err;
    }
    const err = caught as WorkflowInputContractError;
    expect(err.undeclared).toEqual([]);
    expect(err.missingRequired).toEqual([]);
  });
});

describe('defaultRunInputs', () => {
  test('synthesizes declared defaults only, never required inputs', () => {
    expect(defaultRunInputs({ style: { default: 'strict' }, diff: { required: true } })).toEqual({
      style: 'strict',
    });
  });

  test('is undefined when nothing is declared or nothing is defaulted', () => {
    expect(defaultRunInputs(undefined)).toBeUndefined();
    expect(defaultRunInputs({ diff: { required: true } })).toBeUndefined();
  });
});

// #2637 — the input channel is JSON-valued: literals and defaults keep their
// logical type through the one shared contract implementation.
describe('typed input values (#2637)', () => {
  test('typed supplied values resolve with their logical type', () => {
    const resolved = resolveDeclaredInputs(
      { flag: true, count: 3, items: ['a'], meta: { k: 'v' }, note: 'text' },
      {
        flag: {},
        count: {},
        items: {},
        meta: {},
        note: {},
      },
      "Node 'n'",
      "workflow 'w'"
    );
    expect(resolved).toEqual({
      flag: true,
      count: 3,
      items: ['a'],
      meta: { k: 'v' },
      note: 'text',
    });
  });

  test('typed declared defaults resolve with their logical type', () => {
    expect(
      resolveDeclaredInputs({}, { flag: { default: false }, n: { default: 0 } }, 'ctx', 'callee')
    ).toEqual({ flag: false, n: 0 });
    expect(defaultRunInputs({ flag: { default: false }, req: { required: true } })).toEqual({
      flag: false,
    });
  });

  test('contract errors are unchanged for typed maps (undeclared key, missing required)', () => {
    expect(() => resolveDeclaredInputs({ typo: true }, { real: {} }, 'ctx', 'callee')).toThrow(
      /does not declare input 'typo'/
    );
    expect(() => resolveDeclaredInputs({}, { need: { required: true } }, 'ctx', 'callee')).toThrow(
      /requires input 'need'/
    );
  });
});

describe('an input the message fills (`from: message`)', () => {
  const required = { task: { required: true, from: 'message' as const } };
  const given = (text: string) => ({ text, implied: false });
  const implied = (text: string) => ({ text, implied: true });

  test.each([
    {
      label: 'the message, verbatim',
      supplied: {},
      message: given('  do it\n'),
      task: '  do it\n',
    },
    { label: 'the value', supplied: { task: 'x' }, message: undefined, task: 'x' },
    {
      label: 'the value beside a blank message',
      supplied: { task: 'x' },
      message: given(' '),
      task: 'x',
    },
    {
      label: 'the message over a blank value',
      supplied: { task: ' ' },
      message: given('do'),
      task: 'do',
    },
    {
      label: 'the value over an implied message',
      supplied: { task: 'x' },
      message: implied('y'),
      task: 'x',
    },
    { label: 'an implied message', supplied: {}, message: implied('y'), task: 'y' },
    {
      label: 'nothing when both are blank',
      supplied: { task: '\n' },
      message: given(' \t'),
      task: undefined,
    },
    { label: 'nothing when neither is given', supplied: {}, message: undefined, task: undefined },
  ] satisfies {
    label: string;
    supplied: { task?: string };
    message: StartMessage | undefined;
    task: string | undefined;
  }[])('takes $label', ({ supplied, message, task }) => {
    const filled = suppliedWithMessage(
      { ...(supplied as Record<string, string>), other: 1 },
      { ...required, other: {} },
      message,
      'C'
    );
    expect(filled).toEqual(task === undefined ? { other: 1 } : { other: 1, task });
  });

  test('refuses a start that gives both, naming the input', () => {
    expect(() => suppliedWithMessage({ task: 'x' }, required, given('y'), "Workflow 'w'")).toThrow(
      "Workflow 'w': input 'task' takes the message, and this start gives both."
    );
  });

  test('leaves a map alone when no input takes the message, blank values too', () => {
    expect(suppliedWithMessage({ note: ' ' }, { note: {} }, given('y'), 'C')).toEqual({
      note: ' ',
    });
    expect(suppliedWithMessage({ note: ' ' }, undefined, given('y'), 'C')).toEqual({ note: ' ' });
  });

  test('a blank value leaves the declared default standing', () => {
    const declared = { task: { from: 'message' as const, default: 'tidy up' } };
    expect(resolveDeclaredInputs({ task: ' ' }, declared, 'C', 'b')).toEqual({ task: 'tidy up' });
  });

  test('a missing message names the workflow, how to give it and what to write, after other inputs', () => {
    const inputs = { ...required, base: { required: true } };
    inputs.task = { ...inputs.task, description: 'The bug to fix' } as typeof inputs.task;
    const ordinary = (names: readonly string[]) => `Also needs ${names.join()}.`;
    const text = missingInputsText({ name: 'fix', inputs }, ['task', 'base'], ordinary);
    expect(text).toStartWith("Also needs base. Workflow 'fix' needs a message. Give it as");
    for (const way of ['--message <text>', 'in chat:', '`input:`', "input 'task'"])
      expect(text).toContain(way);
    expect(text).toEndWith('What to write: The bug to fix');
    expect(missingInputsText({ name: 'fix', inputs }, ['base'], ordinary)).toBe('Also needs base.');
  });

  test('a child start is refused with the same text, prefixed by its node', () => {
    const child = { name: 'fix', inputs: required };
    const start = () =>
      resolveCallerInputs({}, child, "Node 'n'", "sub-run workflow 'fix'", given(''));
    expect(start).toThrow(`Node 'n': ${missingInputsText(child, ['task'], () => '')}`);
  });
});

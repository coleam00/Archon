import { afterEach, expect, test } from 'bun:test';
import { registerSecret } from './credential-redaction';
import { setOperatorOutput, tellOperator } from './operator-warning';
import { captureOutput } from './test-utils';

afterEach(() => {
  setOperatorOutput(undefined);
});

test('a text prints once for each output set, and nowhere without one', () => {
  const printed: string[] = [];
  const captured = captureOutput();
  try {
    tellOperator('before');
    setOperatorOutput(text => printed.push(text));
    tellOperator('the store is busy');
    tellOperator('the store is busy');
    expect(printed).toEqual(['the store is busy']);
    setOperatorOutput(text => printed.push(text));
    tellOperator('the store is busy');
    setOperatorOutput(undefined);
    tellOperator('after');
  } finally {
    captured.restore();
  }
  expect(printed).toHaveLength(2);
  expect(captured.text()).toBe('');
});

test('a secret and the credentials of a URL are masked', () => {
  const printed: string[] = [];
  setOperatorOutput(text => printed.push(text));
  registerSecret('operator-warning-secret');
  tellOperator('clone of https://bot:hunter2pass@example.com/a/b failed: operator-warning-secret');
  expect(printed).toHaveLength(1);
  expect(printed[0]).not.toContain('operator-warning-secret');
  expect(printed[0]).not.toContain('hunter2pass');
});

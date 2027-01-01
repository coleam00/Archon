import { afterEach, expect, test } from 'bun:test';
import { registerSecret } from './credential-redaction';
import { setOperatorOutput, tellOperator } from './operator-warning';

afterEach(() => {
  setOperatorOutput(undefined);
});

test('a text prints once for each output set, and nowhere without one', () => {
  const printed: string[] = [];
  tellOperator('before');
  setOperatorOutput(text => printed.push(text));
  tellOperator('the store is busy');
  tellOperator('the store is busy');
  expect(printed).toEqual(['the store is busy']);
  setOperatorOutput(text => printed.push(text));
  tellOperator('the store is busy');
  expect(printed).toHaveLength(2);
  setOperatorOutput(undefined);
  tellOperator('after');
  expect(printed).toHaveLength(2);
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

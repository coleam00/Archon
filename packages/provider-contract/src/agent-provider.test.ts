import { describe, expect, test } from 'bun:test';
import { containerEnvArgs } from './agent-provider';

describe('containerEnvArgs', () => {
  test('forwards kept keys as -e pairs in insertion order, dropping undefined and denylisted keys', () => {
    expect(
      containerEnvArgs({
        B_KEEP: 'b',
        PATH: '/host/bin',
        UNSET: undefined,
        HOME: '/Users/x',
        PWD: '/p',
        OLDPWD: '/o',
        SHLVL: '2',
        A_KEEP: 'x=y=z',
      })
    ).toEqual(['-e', 'B_KEEP=b', '-e', 'A_KEEP=x=y=z']);
  });
});

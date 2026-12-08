import { describe, expect, test } from 'bun:test';
import { dockerExecPrefix } from './agent-provider';

const CTX = { kind: 'container' as const, containerId: 'cid-1' };

describe('dockerExecPrefix', () => {
  test('orders -i, -u and -w before the env args and the container id', () => {
    expect(
      dockerExecPrefix({ ...CTX, execUser: 'runner' }, { interactive: true, cwd: '/w', env: {} })
    ).toEqual(['exec', '-i', '-u', 'runner', '-w', '/w', 'cid-1']);
  });

  test('leaves out -i, -u and -w when none is asked for', () => {
    expect(dockerExecPrefix(CTX, { interactive: false, env: {} })).toEqual(['exec', 'cid-1']);
  });

  test('forwards kept keys as -e pairs in insertion order, dropping undefined and denylisted keys', () => {
    expect(
      dockerExecPrefix(CTX, {
        interactive: false,
        env: {
          B_KEEP: 'b',
          PATH: '/host/bin',
          UNSET: undefined,
          HOME: '/Users/x',
          PWD: '/p',
          OLDPWD: '/o',
          SHLVL: '2',
          EMPTY: '',
          A_KEEP: 'x=y=z',
        },
      })
    ).toEqual(['exec', '-e', 'B_KEEP=b', '-e', 'EMPTY=', '-e', 'A_KEEP=x=y=z', 'cid-1']);
  });
});

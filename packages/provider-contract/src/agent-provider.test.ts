import { describe, expect, test } from 'bun:test';
import { dockerExecPrefix, withUserCredentials, type AgentRequestOptions } from './agent-provider';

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

describe('withUserCredentials', () => {
  test("lays a provider's delivery over the request: its env wins and is named and protected", () => {
    const credential = { vendor: 'openrouter', kind: 'api_key', key: 'k' } as const;
    const current = async (): Promise<typeof credential> => credential;
    expect(
      withUserCredentials<AgentRequestOptions>(
        { model: 'm', env: { SHARED: 'project', KEEP: 'kept' }, protectedEnvKeys: ['KEEP'] },
        { env: { SHARED: 'user' }, userCredentials: [credential], current }
      )
    ).toEqual({
      model: 'm',
      env: { SHARED: 'user', KEEP: 'kept' },
      protectedEnvKeys: ['KEEP', 'SHARED'],
      userCredentialEnvKeys: ['SHARED'],
      userCredentials: [credential],
      currentUserCredential: current,
    });
  });

  test('a request without a delivery is left as it is', () => {
    const options = { model: 'm', env: { A: 'a' } };
    expect(withUserCredentials(options, undefined)).toBe(options);
  });
});

import { afterEach, describe, expect, it } from 'bun:test';
import { redactCredentialValues, registerSecret } from './credential-redaction';

const ENV_KEYS = ['GH_TOKEN', 'GITLAB_TOKEN', 'GITEA_TOKEN', 'SHORT_TOKEN'] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('redactCredentialValues', () => {
  it('masks a registered value with no per-call values, also JSON-escaped', () => {
    const token = 'registered-token-"quoted"\\path';
    registerSecret(token);
    const line = `plain ${token} json ${JSON.stringify({ token })}`;
    const masked = redactCredentialValues(line);
    expect(masked.includes(token)).toBe(false);
    expect(masked.includes(JSON.stringify(token).slice(1, -1))).toBe(false);
    expect(masked).toBe('plain [REDACTED] json {"token":"[REDACTED]"}');
  });

  it('masks a forge token from the process env, read at redaction time', () => {
    process.env.GH_TOKEN = 'env-github-token-value';
    process.env.GITLAB_TOKEN = 'glpat-abc123456';
    process.env.GITEA_TOKEN = 'gitea-secret-456';
    expect(
      redactCredentialValues('a env-github-token-value b glpat-abc123456 c gitea-secret-456')
    ).toBe('a [REDACTED] b [REDACTED] c [REDACTED]');
  });

  it('matches regex metacharacters literally', () => {
    process.env.GH_TOKEN = 'token.a+[b](c)${d}^|?\\end';
    expect(redactCredentialValues(`${process.env.GH_TOKEN} tokenXaabcccc`)).toBe(
      '[REDACTED] tokenXaabcccc'
    );
  });

  it('ignores short process-wide values but masks short per-call values', () => {
    registerSecret('true');
    process.env.SHORT_TOKEN = 'abc';
    expect(redactCredentialValues('true abc')).toBe('true abc');
    expect(redactCredentialValues('true abc', ['abc'])).toBe('true [REDACTED]');
  });

  it('masks an unregistered GitHub App installation token by its prefix', () => {
    expect(redactCredentialValues(`x ghs_${'a'.repeat(36)} y`)).toBe('x [REDACTED] y');
  });
});

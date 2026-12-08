import { describe, expect, it } from 'bun:test';
import { collectCredentialValues, redactCredentialValues } from './credential-redaction';

const redact = (input: string, env: Record<string, string> = {}): string =>
  redactCredentialValues(input, collectCredentialValues(env));

describe('redactCredentialValues', () => {
  it('redacts a secret-named env value outside any fixed list, and a ghs_ token', () => {
    expect(
      redact('failed with entsecret123 and ghs_ABCDEFGHIJKLMNOPQRSTUV', {
        GH_ENTERPRISE_TOKEN: 'entsecret123',
      })
    ).toBe('failed with [REDACTED] and [REDACTED]');
  });

  it('removes URL userinfo on any host, whole', () => {
    expect(redact('https://tok123@github.com/o/r.git')).toBe(
      'https://[REDACTED]@github.com/o/r.git'
    );
    expect(redact('clone https://oauth2:glpat-secret@gitlab.example.com/o/r.git failed')).toBe(
      'clone https://[REDACTED]@gitlab.example.com/o/r.git failed'
    );
    expect(redact('ssh://user:pass@host/repo')).toBe('ssh://[REDACTED]@host/repo');
  });

  it('returns a remote without credentials byte-identical', () => {
    for (const remote of [
      'https://github.com/o/r.git',
      'git@github.com:o/r.git',
      'see https://gitlab.example.com/o/r and https://example.com/docs/a@b for details',
    ]) {
      expect(redact(remote, { GH_TOKEN: 'ghp_unrelated' })).toBe(remote);
    }
  });

  it('returns text with nothing to redact unchanged', () => {
    expect(redact('Normal error message')).toBe('Normal error message');
  });

  it('redacts an env value inside userinfo to a single marker', () => {
    expect(
      redact('https://glpat-abc123@gitlab.example.com/o/r', { GITLAB_TOKEN: 'glpat-abc123' })
    ).toBe('https://[REDACTED]@gitlab.example.com/o/r');
  });

  it('replaces regex metacharacters literally without matching lookalikes', () => {
    const secret = 'token.a+[b](c)${d}^|?\\end';
    expect(redact(`${secret} tokenXaabcccc`, { GH_TOKEN: secret })).toBe(
      '[REDACTED] tokenXaabcccc'
    );
  });
});

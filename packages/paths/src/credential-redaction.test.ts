import { describe, expect, it } from 'bun:test';
import {
  collectCredentialValues,
  redactCredentialValues,
  redactRemoteCredentials,
} from './credential-redaction';

const redact = (input: string, env: Record<string, string> = {}): string =>
  redactCredentialValues(input, collectCredentialValues(env));

describe('redactCredentialValues', () => {
  it('redacts a secret-named env value outside any fixed list, and a ghs_ token', () => {
    expect(
      redact('failed with entsecret123 and ghs_ABCDEF', { GH_ENTERPRISE_TOKEN: 'entsecret123' })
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

  it('removes userinfo through the last @ of the authority, as an email login has two', () => {
    expect(redact('https://me@corp.example:token@github.com/acme/app')).toBe(
      'https://[REDACTED]@github.com/acme/app'
    );
  });

  it('returns a remote without credentials byte-identical', () => {
    for (const remote of [
      'https://github.com/o/r.git',
      'git@github.com:o/r.git',
      'see https://gitlab.example.com/o/r and https://example.com/docs/a@b for details',
      'https://example.com?from=a@b',
    ]) {
      expect(redact(remote, { GH_TOKEN: 'ghp_unrelated' })).toBe(remote);
    }
  });

  it('never reaches past a quote, so JSON with a host-only URL and an email keeps its fields', () => {
    const json = JSON.stringify({ origin: 'https://github.com', owner: 'a@b.com' });
    expect(redact(json)).toBe(json);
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

describe('redactRemoteCredentials', () => {
  it('removes userinfo and env values but keeps a ghs_-shaped repository name', () => {
    const values = collectCredentialValues({ GITLAB_TOKEN: 'glpat-abc123' });
    expect(redactRemoteCredentials('https://github.com/o/ghs_ABCDEF.git', values)).toBe(
      'https://github.com/o/ghs_ABCDEF.git'
    );
    expect(redactRemoteCredentials('https://tok@host/glpat-abc123', values)).toBe(
      'https://[REDACTED]@host/[REDACTED]'
    );
  });
});

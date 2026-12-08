import { afterEach, describe, expect, it } from 'bun:test';
import { redactCredentialValues, redactLogLine, registerSecret } from './credential-redaction';

const ENV_KEYS = ['GH_TOKEN', 'GITLAB_TOKEN', 'GITEA_TOKEN', 'SHORT_TOKEN', 'DB_PASSWORD'] as const;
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

  it('masks a short forge env value in text, but does not register a short value', () => {
    process.env.GITEA_TOKEN = 'gt-abc';
    registerSecret('true');
    expect(redactCredentialValues('true gt-abc')).toBe('true [REDACTED]');
  });

  it('keeps an early registered value masked after many later registrations', () => {
    const first = 'first-registered-token-0001';
    registerSecret(first);
    for (let i = 0; i < 5000; i++) registerSecret(`later-registered-token-${String(i)}`);
    expect(redactCredentialValues(`saw ${first}`)).toBe('saw [REDACTED]');
  });

  it('masks an unregistered GitHub App installation token by its prefix', () => {
    expect(redactCredentialValues(`x ghs_${'a'.repeat(36)} y`)).toBe('x [REDACTED] y');
  });
});

describe('redactLogLine', () => {
  it('keeps the line valid JSON when a secret matches a number or an escape', () => {
    process.env.DB_PASSWORD = '12345678';
    process.env.SHORT_TOKEN = 'abc';
    const line = `${JSON.stringify({
      time: 912345678000,
      port: 12345678,
      msg: 'pw 12345678, abc',
      tab: '\test1234',
    })}\n`;
    const masked = redactLogLine(line);
    expect(JSON.parse(masked)).toEqual({
      time: 912345678000,
      port: '[REDACTED]',
      msg: 'pw [REDACTED], abc',
      tab: '\test1234',
    });
    expect(masked.endsWith('\n')).toBe(true);
  });

  it('masks a secret with a quote inside a JSON payload in the message', () => {
    process.env.DB_PASSWORD = 'pass"word-123';
    const line = `${JSON.stringify({ msg: `payload ${JSON.stringify({ p: 'pass"word-123' })}` })}\n`;
    const masked = redactLogLine(line);
    expect(masked.includes('word-123')).toBe(false);
    expect(JSON.parse(masked)).toEqual({ msg: 'payload {"p":"[REDACTED]"}' });
  });

  it('returns a line without secrets unchanged', () => {
    const line = '{"level":30,"msg":"plain"}\n';
    expect(redactLogLine(line)).toBe(line);
  });
});

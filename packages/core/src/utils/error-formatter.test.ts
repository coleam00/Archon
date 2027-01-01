import { describe, test, expect } from 'bun:test';
import { classifyAndFormatError, formatProviderFailure } from './error-formatter';
import { TerminalStatusWriteError } from '@archon/workflows/terminal-status-write';
import { buildAiProfile, resolveTierWithFallback } from '@archon/workflows/model-validation';

// Errors whose words read like a credential and hold none.
const ORDINARY_ERRORS = [
  'Failed to parse .archon/config.yaml: Unexpected scalar token at line 3',
  "Repository 'acme/design-tokens' was not found",
  'max output tokens exceeded',
];

function withEnv(key: string, value: string, run: () => void): void {
  const previous = process.env[key];
  process.env[key] = value;
  try {
    run();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

test.each(ORDINARY_ERRORS)('both formatters show an ordinary error as written: %s', message => {
  expect(classifyAndFormatError(new Error(message))).toBe(`⚠️ ${message}`);
  expect(formatProviderFailure({ class: 'unknown', evidence: message }, [])).toStartWith(
    `⚠️ AI error: ${message}. `
  );
});

test('both formatters mask a credential from the env and one passed for the call', () => {
  withEnv('ARCHON_FORMATTER_TEST_API_KEY', 'env-credential-value', () => {
    const text = 'Rejected env-credential-value and call-credential-value';
    const values = ['call-credential-value'];
    const masked = 'Rejected [REDACTED] and [REDACTED]';
    expect(classifyAndFormatError(new Error(text), {}, values)).toBe(`⚠️ ${masked}`);
    expect(formatProviderFailure({ class: 'auth', evidence: text }, values)).toContain(
      `credentials: ${masked}. Reconnect`
    );
  });
});

describe('classifyAndFormatError', () => {
  test.each(['', '   '])('says something for an error without a message: %p', message => {
    expect(classifyAndFormatError(new Error(message))).toBe('⚠️ An unexpected error occurred.');
  });

  describe('terminal status write failures', () => {
    // #2910: nothing closer catches the error of a run handled during a message, so
    // handleMessage's catch formats it here. The retained run needs status recovery guidance.
    test('names the unrecorded status instead of the generic fallback', () => {
      const result = classifyAndFormatError(
        new TerminalStatusWriteError(new Error('SQLITE_BUSY: database is locked'))
      );
      expect(result).toContain('final status could not be saved');
      expect(result).toContain('archon workflow status');
      expect(result).not.toContain('/reset');
    });

    test('spells the status command for the surface', () => {
      const result = classifyAndFormatError(new TerminalStatusWriteError(new Error('gone')), {
        formatWorkflowCommand: command => `/runs ${command}`,
      });
      expect(result).toContain('`/runs status`');
      expect(result.replaceAll('/runs ', '')).not.toContain('/workflow ');
    });
  });
});

describe('TierResolutionError', () => {
  test('delivers the real tier-resolution guidance verbatim (never the generic fallback)', () => {
    // The actual error the chat path hits when the default provider ships no
    // built-in tiers and none are configured — derived, not restated.
    let thrown: Error | undefined;
    try {
      resolveTierWithFallback(buildAiProfile('pi'), 'large');
    } catch (err) {
      thrown = err as Error;
    }
    if (!thrown) throw new Error('expected resolveTierWithFallback to throw');

    const formatted = classifyAndFormatError(thrown);
    expect(formatted).toBe(`⚠️ ${thrown.message}`);
    expect(formatted).toContain('archon ai tier set');
    expect(formatted).toContain('https://archon.diy/');
    expect(formatted).not.toContain('/reset');
  });
});

describe('formatProviderFailure', () => {
  test.each([
    ['auth', 'The AI provider rejected its credentials: Invalid API key'],
    ['quota_exhausted', 'AI usage limit reached. Please wait and try again.'],
    ['budget_exceeded', 'The turn stopped at its spend limit.'],
    [
      'misconfigured',
      'The AI provider is not set up correctly: Invalid API key. Fix its configuration',
    ],
    ['rate_limited', 'The AI provider is rate limiting requests.'],
    ['overloaded', 'The AI provider is at capacity'],
    ['transient', 'The AI provider failed temporarily: Invalid API key. Try again.'],
    [
      'unknown',
      "AI error: Invalid API key. Archon cannot tell whether trying again will help. /reset helps only if the agent session itself is the problem, such as a full context window. It ends this conversation's paused and failed runs and removes their worktrees, with uncommitted files.",
    ],
  ] as const)('%s failures get their own advice', (failureClass, expected) => {
    expect(
      formatProviderFailure({ class: failureClass, evidence: 'Invalid API key' }, [])
    ).toContain(expected);
  });

  test('the class picks the advice, never the words', () => {
    // Words that read as a usage limit do not turn an auth failure into usage advice.
    const message = formatProviderFailure(
      {
        class: 'auth',
        evidence: 'rate limit reached, usage limit, session limit',
      },
      []
    );
    expect(message).toStartWith('⚠️ The AI provider rejected its credentials');
    expect(message).not.toContain('AI usage limit reached');
  });

  test('names the reset instant of an exhausted quota', () => {
    expect(
      formatProviderFailure(
        {
          class: 'quota_exhausted',
          evidence: "You've hit your session limit",
          resetAt: '2026-09-25T18:00:00.000Z',
        },
        []
      )
    ).toBe(
      '⚠️ AI usage limit reached (resets 2026-09-25T18:00:00.000Z). Please wait and try again.'
    );
  });

  test('masks a key lying across the cut before cutting', () => {
    const key = 'longkey-0123456789';
    const evidence = `${'x'.repeat(595)}${key} was refused`;
    const message = formatProviderFailure({ class: 'unknown', evidence }, [key]);
    expect(message).toContain(`${'x'.repeat(595)}[REDA…`);
    expect(message).not.toContain('longk');
  });
});

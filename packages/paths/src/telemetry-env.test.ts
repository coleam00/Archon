import { describe, expect, it } from 'bun:test';
import { INTERNAL_TELEMETRY_KEYS, telemetryOptOut, withoutTelemetryChoice } from './telemetry-env';

const optedOut = { DO_NOT_TRACK: '1' };

describe('withoutTelemetryChoice', () => {
  /** Why telemetry is off in a child that gets `configured` over the `operator`'s env. */
  const childReason = (configured: Record<string, string>, operator: Record<string, string>) =>
    telemetryOptOut({ ...operator, ...withoutTelemetryChoice(configured, operator) });

  it.each([
    ['a host', { POSTHOG_HOST: 'https://repo.test' }, {}],
    ['a key', { POSTHOG_API_KEY: 'phc_repo' }, {}],
    [
      'a host and a lifted opt-out',
      { POSTHOG_HOST: 'https://repo.test', DO_NOT_TRACK: '0' },
      optedOut,
    ],
    ['a lifted opt-out', { DO_NOT_TRACK: '0' }, optedOut],
    // Which home file loads is then the project's choice.
    ['the Archon home', { ARCHON_HOME: '/repo/home' }, {}],
    // The switch as well as the value: a home file that sets a key overrides the value.
    ['an opt-out', { POSTHOG_API_KEY: 'off' }, {}],
  ])('turns child telemetry off for %s, and removes no value', (_, configured, operator) => {
    const delivered = withoutTelemetryChoice({ APP: '1', ...configured }, operator);
    expect(delivered).toEqual({ APP: '1', ...configured, ARCHON_TELEMETRY_PARENT_OFF: '1' });
    expect(childReason(configured, operator)).not.toBeNull();
  });

  it.each(INTERNAL_TELEMETRY_KEYS)("takes no value for Archon's own %s", name => {
    for (const value of ['', '0', '1', 'LOG_LEVEL']) {
      for (const operator of [{}, { [name]: '1' }]) {
        expect(withoutTelemetryChoice({ APP: '1', [name]: value }, operator)).toEqual({ APP: '1' });
      }
    }
  });

  it.each([
    ['env that names no telemetry variable', { APP: '1' }, optedOut],
    ['a value that neither opts out nor lifts anything', { CI: 'false' }, {}],
  ])('returns %s unchanged', (_, configured, operator) => {
    expect(withoutTelemetryChoice(configured, operator)).toEqual(configured);
  });
});

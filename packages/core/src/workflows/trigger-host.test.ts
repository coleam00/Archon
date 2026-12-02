import { describe, expect, test } from 'bun:test';
import { hostname } from 'node:os';
import { defaultTriggerHost, type TriggerHost } from './trigger-host';

describe('defaultTriggerHost', () => {
  test('is the machine host name when ARCHON_TRIGGER_HOST is unset or blank', () => {
    const machine: TriggerHost = { hostId: hostname(), from: "this machine's host name" };
    expect(defaultTriggerHost({})).toEqual(machine);
    expect(defaultTriggerHost({ ARCHON_TRIGGER_HOST: '  ' })).toEqual(machine);
  });

  test('ARCHON_TRIGGER_HOST wins, trimmed', () => {
    expect(defaultTriggerHost({ ARCHON_TRIGGER_HOST: ' build-host-1 ' })).toEqual({
      hostId: 'build-host-1',
      from: 'ARCHON_TRIGGER_HOST',
    });
  });
});

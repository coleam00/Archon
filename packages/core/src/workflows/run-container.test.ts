import { describe, expect, test } from 'bun:test';
import { resolveContainerBackendConfig, runsInContainer } from './run-container';

describe('whether a folder start runs in a container', () => {
  const configOn = { container: { enabled: true } };

  test("the start's choice, then the workflow, then the config", () => {
    expect(runsInContainer(false, { container: { enabled: true } }, configOn)).toBe(false);
    expect(runsInContainer(true, { container: { enabled: false } }, undefined)).toBe(true);
    expect(runsInContainer(undefined, { container: { enabled: false } }, configOn)).toBe(false);
    expect(runsInContainer(undefined, {}, configOn)).toBe(true);
    expect(runsInContainer(undefined, {}, undefined)).toBe(false);
  });
});

describe('resolveContainerBackendConfig', () => {
  test('applies defaults when config is absent', () => {
    expect(resolveContainerBackendConfig(undefined)).toEqual({
      image: 'archon-runner:latest',
      network: 'bridge',
      memoryMb: 4096,
      pidsLimit: 512,
    });
  });

  test('passes through valid values', () => {
    expect(
      resolveContainerBackendConfig({
        image: '  my-runner:1  ',
        network: 'none',
        memoryMb: 2048,
        pidsLimit: 256,
      })
    ).toEqual({ image: 'my-runner:1', network: 'none', memoryMb: 2048, pidsLimit: 256 });
  });
});

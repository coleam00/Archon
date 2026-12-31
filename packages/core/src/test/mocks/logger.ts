import { mock } from 'bun:test';
import type { Logger } from '@archon/paths';

export interface MockLogger extends Logger {
  fatal: ReturnType<typeof mock>;
  error: ReturnType<typeof mock>;
  warn: ReturnType<typeof mock>;
  info: ReturnType<typeof mock>;
  debug: ReturnType<typeof mock>;
  trace: ReturnType<typeof mock>;
  child: ReturnType<typeof mock>;
}

export function createMockLogger(): MockLogger {
  const logger = {
    fatal: mock(() => undefined),
    error: mock(() => undefined),
    warn: mock(() => undefined),
    info: mock(() => undefined),
    debug: mock(() => undefined),
    trace: mock(() => undefined),
    child: mock(() => logger),
    bindings: mock(() => ({ module: 'test' })),
    isLevelEnabled: mock(() => true),
    level: 'info',
  } as unknown as MockLogger;
  return logger;
}

/**
 * Every argument the given logger mocks received, as text that keeps an Error's name,
 * message and stack (`JSON.stringify` drops them), so a test can assert that no logged
 * diagnostic carries a value.
 */
export function loggedText(...mocks: { mock: { calls: unknown[][] } }[]): string {
  return JSON.stringify(
    mocks.flatMap(m => m.mock.calls),
    (_key, value: unknown) =>
      value instanceof Error
        ? { name: value.name, message: value.message, stack: value.stack }
        : value
  );
}

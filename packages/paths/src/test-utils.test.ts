import { afterEach, describe, expect, test } from 'bun:test';
import { type LogDestination, rootLogger, setLogDestination } from './logger';
import { assertTokenAbsent, captureOutput, githubTokenSentinel } from './test-utils';

/**
 * A token written in two halves to one stream, with an unrelated log line written between
 * them to the other stream. The log line must not land between the halves.
 */
function splitAroundLog(stream: LogDestination): () => void {
  const token = githubTokenSentinel('GH_TOKEN', `split around a log on ${stream}`);
  const level = rootLogger.level;
  rootLogger.level = 'info';
  setLogDestination(stream === 'stderr' ? 'stdout' : 'stderr');
  const captured = captureOutput();
  try {
    process[stream].write(token.slice(0, 12));
    rootLogger.info('unrelated line');
    if (stream === 'stderr') console.error(token.slice(12));
    else console.log(token.slice(12));
  } finally {
    captured.restore();
    rootLogger.level = level;
  }
  return () => assertTokenAbsent(captured, token, 'probe');
}

describe('assertTokenAbsent', () => {
  afterEach(() => setLogDestination('stdout'));

  test.each(['stderr', 'stdout'] as const)(
    'finds a token split on %s around a log line written to the other stream',
    stream => {
      expect(splitAroundLog(stream)).toThrow(
        `token leaked on probe in ${stream}, split across writes`
      );
    }
  );

  test('checks text recorded after the capture is restored', () => {
    const token = githubTokenSentinel('GH_TOKEN', 'recorded after restore');
    const captured = captureOutput();
    captured.restore();
    captured.record(`setup note ${token}`);
    expect(() => assertTokenAbsent(captured, token, 'probe')).toThrow(
      'token leaked on probe in returned, via returned'
    );
  });
});

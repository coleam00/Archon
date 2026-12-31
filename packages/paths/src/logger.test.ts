import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { spawn } from 'node:child_process';
import { registerSecret, runWithSecrets } from './credential-redaction';
import { createLogger, setLogDestination, setLogLevel, getLogLevel, setLogSink } from './logger';
import { formatLogLine } from './log-terminal-format';

const originalLevel = getLogLevel();

describe('logger', () => {
  afterEach(() => {
    setLogLevel(originalLevel);
  });

  beforeEach(() => {
    // Reset to default level before each test
    setLogLevel('info');
  });

  describe('createLogger', () => {
    it('returns a logger with module binding', () => {
      const log = createLogger('test-module');
      const bindings = log.bindings();
      expect(bindings.module).toBe('test-module');
    });

    it('supports dotted namespace modules', () => {
      const log = createLogger('workflow.executor');
      const bindings = log.bindings();
      expect(bindings.module).toBe('workflow.executor');
    });
  });

  describe('setLogLevel', () => {
    it('changes the effective level', () => {
      setLogLevel('debug');
      expect(getLogLevel()).toBe('debug');
    });

    it('throws on invalid level', () => {
      expect(() => setLogLevel('invalid')).toThrow("Invalid log level: 'invalid'. Valid levels:");
    });

    it('handles mixed case variations', () => {
      setLogLevel('Trace');
      expect(getLogLevel()).toBe('trace');
      setLogLevel('FATAL');
      expect(getLogLevel()).toBe('fatal');
      setLogLevel('WaRn');
      expect(getLogLevel()).toBe('warn');
    });
  });

  describe('level of a logger that already exists', () => {
    afterEach(() => {
      setLogSink(undefined);
    });

    it('follows each later level change, up and down', () => {
      const written: string[] = [];
      setLogSink(line => {
        const { module, msg } = JSON.parse(line) as { module: string; msg: string };
        written.push(`${module}: ${msg}`);
      });
      const log = createLogger('test-existing');

      setLogLevel('warn');
      expect(log.isLevelEnabled('info')).toBe(false);
      log.info('info at warn');
      log.warn('warn at warn');

      setLogLevel('debug');
      expect(log.isLevelEnabled('debug')).toBe(true);
      log.debug('debug at debug');

      setLogLevel('silent');
      log.fatal('fatal at silent');

      expect(written).toEqual(['test-existing: warn at warn', 'test-existing: debug at debug']);
    });
  });

  describe('log line', () => {
    const lines: Record<string, unknown>[] = [];
    beforeEach(() => {
      lines.length = 0;
      setLogSink(line => lines.push(JSON.parse(line)));
    });
    afterEach(() => {
      setLogSink(undefined);
    });

    it('a level set on one logger changes neither its parent nor the others', () => {
      const quiet = createLogger('quiet');
      quiet.level = 'error';
      quiet.info('hidden');
      quiet.child({ part: 1 }).info('hidden too');
      createLogger('other').info('shown');
      expect(lines.map(line => line.msg)).toEqual(['shown']);
    });

    it('writes what it can of a value JSON cannot hold', () => {
      const cycle: Record<string, unknown> = { a: 1 };
      cycle.self = cycle;
      const shared = { z: 1 };
      const broken = {
        toJSON(): never {
          throw new Error('no');
        },
      };
      createLogger('t').warn({ cycle, big: 12n, broken, both: [shared, shared, 1n] }, 'odd');
      expect(lines).toEqual([
        expect.objectContaining({
          msg: 'odd',
          cycle: { a: 1, self: '[Circular]' },
          big: '12',
          broken: '[unable to serialize]',
          both: [{ z: 1 }, { z: 1 }, '1'],
        }),
      ]);
    });

    it('a field cannot replace the level, the time or the message of the call', () => {
      createLogger('t').error({ level: 'low', time: 'then', msg: 'field' }, 'call');
      createLogger('t').error({ msg: 'field' });
      expect(lines).toEqual([
        expect.objectContaining({ level: 50, time: expect.any(Number), msg: 'call' }),
        expect.objectContaining({ msg: 'field' }),
      ]);
    });

    it('an error alone is logged as `err` with its message', () => {
      createLogger('t').error(new Error('boom'));
      expect(lines).toEqual([
        expect.objectContaining({ msg: 'boom', err: expect.objectContaining({ type: 'Error' }) }),
      ]);
    });

    it('on a terminal shows level, local time, message, fields and the stack as lines', () => {
      const time = new Date(2026, 0, 2, 3, 4, 5, 6).getTime();
      const text = formatLogLine(
        JSON.stringify({
          level: 40,
          time,
          pid: 1,
          hostname: 'h',
          module: 'm',
          err: { stack: 'Error: x\n    at y', code: 1 },
          msg: 'hello',
        })
      );
      expect(Bun.stripANSI(text)).toMatch(
        /^WARN \[2026-01-02 03:04:05\.006 [+-]\d{4}\]: hello\n {4}module: "m"\n {4}err: \{\n {6}"stack":\n {10}Error: x\n {14}at y\n {6}"code": 1\n {4}\}\n$/
      );
      expect(text).toContain('\u001b[33mWARN');
    });
  });

  describe('credential masking', () => {
    afterEach(() => {
      setLogSink(undefined);
    });

    it('masks a registered token in the message, a nested field and an error with its cause', () => {
      // No `ghs_` prefix: masking comes from registration, not the prefix match.
      const token = 'registered-user-token-0123456789';
      registerSecret(token);
      const lines: string[] = [];
      setLogSink(line => lines.push(line));
      const err = new Error(`push failed for ${token}`, {
        cause: new Error(`helper said ${token}`),
      });
      createLogger('test-redaction').error(
        {
          request: { headers: { authorization: `token ${token}` } },
          err,
          url: 'https://a.example/x',
        },
        `minted ${token}`
      );
      expect(lines).toHaveLength(1);
      const line = lines[0] ?? '';
      expect(line.includes(token)).toBe(false);
      const parsed = JSON.parse(line) as {
        msg: string;
        url: string;
        request: { headers: { authorization: string } };
        err: { message: string };
      };
      expect(parsed.msg).toBe('minted [REDACTED]');
      expect(parsed.request.headers.authorization).toBe('token [REDACTED]');
      expect(parsed.err.message).toContain('push failed for [REDACTED]');
      expect(line).toContain('helper said [REDACTED]');
      expect(parsed.url).toBe('https://a.example/x');
    });

    it('masks URL userinfo in an error message and its stack', () => {
      const lines: string[] = [];
      setLogSink(line => lines.push(line));
      createLogger('test-redaction').error(
        { err: new Error('clone failed for https://tok123@github.com/o/r.git') },
        'clone failed'
      );
      const line = lines[0] ?? '';
      expect(line.includes('tok123')).toBe(false);
      const { err } = JSON.parse(line) as { err: { message: string; stack: string } };
      expect(err.message).toBe('clone failed for https://***@github.com/o/r.git');
      expect(err.stack).toContain('https://***@github.com/o/r.git');
    });

    it('masks a registered token on the default stream, with no sink', () => {
      const token = 'registered-stream-token-0123456789';
      registerSecret(token);
      // Production keeps the stream plain JSON on the process stream, even on a TTY.
      const nodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      const written: string[] = [];
      const write = spyOn(process.stderr, 'write').mockImplementation(chunk => {
        written.push(String(chunk));
        return true;
      });
      setLogDestination('stderr');
      try {
        createLogger('test-redaction').error(`minted ${token}`);
      } finally {
        setLogDestination('stdout');
        write.mockRestore();
        if (nodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = nodeEnv;
      }
      const line = written.join('');
      expect(line.includes(token)).toBe(false);
      expect((JSON.parse(line) as { msg: string }).msg).toBe('minted [REDACTED]');
    });
  });

  describe('the secrets of a run', () => {
    afterEach(() => {
      setLogSink(undefined);
    });

    it('are masked in every line its work logs, and in no line of another run', async () => {
      const lines: Record<string, unknown>[] = [];
      setLogSink(line => lines.push(JSON.parse(line) as Record<string, unknown>));
      const log = createLogger('test');
      const text = 'first-run-secret second-run-secret';
      const work = (run: string, secret: string) =>
        runWithSecrets([secret, '1'], async () => {
          await Bun.sleep(1);
          log.error(
            { run, err: new Error('failed', { cause: new Error(text) }) },
            `${text} [exit 1]`
          );
          await new Promise(resolve => {
            const child = spawn(process.execPath, ['--version'], { stdio: 'ignore' });
            child.once('exit', () => {
              log.warn({ run, evidence: { nested: [text] } }, 'child ended');
              resolve(undefined);
            });
          });
        });
      await Promise.all([work('first', 'first-run-secret'), work('second', 'second-run-secret')]);
      log.info({ run: 'none' }, text);

      const shown = (run: string) =>
        lines.filter(line => line.run === run).map(line => JSON.stringify(line));
      expect(shown('first')).toHaveLength(2);
      expect(shown('second')).toHaveLength(2);
      for (const line of shown('first')) {
        expect(line).not.toContain('first-run-secret');
        expect(line).toContain('second-run-secret');
      }
      for (const line of shown('second')) {
        expect(line).not.toContain('second-run-secret');
        expect(line).toContain('first-run-secret');
      }
      expect(shown('first')[0]).toContain('[exit 1]');
      expect(shown('none')[0]).toContain(text);
    });
  });
});

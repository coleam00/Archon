import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { registerSecret } from './credential-redaction';
import { createLogger, setLogDestination, setLogLevel, getLogLevel, setLogSink } from './logger';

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
      // Pino child loggers have bindings accessible via the bindings() method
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
});

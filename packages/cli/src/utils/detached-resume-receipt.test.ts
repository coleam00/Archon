import { afterEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';
import { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { PassThrough } from 'node:stream';
import { DETACHED_RUN_FAILED_EXIT_CODE } from './workflow-exit-code';
import {
  DETACHED_RESUME_CONFIRMATION_MS,
  DETACHED_RESUME_RECEIPT_ENV,
  detachedResumeReceipt,
  consumeDetachedResumeReceiptRequest,
  waitForDetachedResumeReceipt,
} from './detached-resume-receipt';

const ACCEPTED = detachedResumeReceipt({ ok: true });
const REFUSAL = {
  code: 'item_held',
  message: 'Run r-1 holds the item.',
  final: false,
  holderRunId: 'r-1',
} as const;

afterEach(() => {
  jest.useRealTimers();
  Reflect.deleteProperty(process.env, DETACHED_RESUME_RECEIPT_ENV);
});

function fixture(): {
  child: ChildProcess;
  pipe: PassThrough;
  unref: ReturnType<typeof spyOn>;
  result: ReturnType<typeof waitForDetachedResumeReceipt>;
} {
  const child = new ChildProcess();
  const pipe = new PassThrough();
  const unref = spyOn(child, 'unref').mockImplementation(() => {});
  const result = waitForDetachedResumeReceipt(
    child,
    pipe,
    (code, signal) => new Error(`No receipt: exit ${String(code)}, signal ${String(signal)}`)
  );
  return { child, pipe, unref, result };
}

function expectReleased(f: ReturnType<typeof fixture>): void {
  expect(f.pipe.destroyed).toBe(true);
  expect(f.unref).toHaveBeenCalledTimes(1);
  expect(f.child.listenerCount('exit')).toBe(0);
  expect(f.child.listenerCount('error')).toBe(0);
  expect(f.child.listenerCount('close')).toBe(0);
  expect(f.pipe.listenerCount('data')).toBe(0);
  expect(f.pipe.listenerCount('error')).toBe(0);
  expect(f.pipe.listenerCount('end')).toBe(0);
  expect(f.pipe.listenerCount('close')).toBe(0);
}

describe('detached resume acceptance', () => {
  it('waits beyond the startup window, accepts fragmented bytes, and releases the child', async () => {
    jest.useFakeTimers();
    const f = fixture();
    let accepted = false;
    void f.result.then(() => {
      accepted = true;
    });
    jest.advanceTimersByTime(501);
    await Promise.resolve();
    expect(accepted).toBe(false);
    f.pipe.write(ACCEPTED.slice(0, 5));
    expect(accepted).toBe(false);
    f.pipe.write(ACCEPTED.slice(5));
    expect(await f.result).toEqual({ ok: true });
    expectReleased(f);
    jest.advanceTimersByTime(DETACHED_RESUME_CONFIRMATION_MS);
    expectReleased(f);
  });

  it('carries the refusal the child met before acceptance', async () => {
    const f = fixture();
    f.pipe.write(detachedResumeReceipt({ ok: false, refusal: REFUSAL }));
    f.child.emit('close', 1, null);
    expect(await f.result).toEqual({ ok: false, refusal: REFUSAL });
    expectReleased(f);
  });

  it('lets buffered acceptance win over process exit', async () => {
    const f = fixture();
    f.child.emit('exit', 0, null);
    f.pipe.write(ACCEPTED);
    f.child.emit('close', 0, null);
    await f.result;
    expectReleased(f);
  });

  // A child writes its receipt and exits at once; Bun can emit its close before the data.
  for (const [name, outcome] of [
    ['an acceptance', { ok: true }],
    ['a refusal', { ok: false, refusal: REFUSAL }],
  ] as const) {
    it(`counts ${name} that arrives after the child closes`, async () => {
      const f = fixture();
      f.child.emit('exit', 0, null);
      f.child.emit('close', 0, null);
      const receipt = detachedResumeReceipt(outcome);
      f.pipe.write(receipt.slice(0, 5));
      f.pipe.write(receipt.slice(5));
      expect(await f.result).toEqual(outcome);
      expectReleased(f);
    });
  }

  for (const code of [0, 1, DETACHED_RUN_FAILED_EXIT_CODE]) {
    it(`refuses exit ${String(code)} without acceptance`, async () => {
      const f = fixture();
      f.child.emit('exit', code, null);
      f.child.emit('close', code, null);
      f.pipe.end();
      await expect(f.result).rejects.toThrow(`exit ${String(code)}`);
      expectReleased(f);
    });
  }

  it('preserves pipe errors', async () => {
    const f = fixture();
    const error = new Error('pipe failed');
    f.pipe.emit('error', error);
    await expect(f.result).rejects.toBe(error);
    expectReleased(f);
  });

  it('keeps the exit details when the pipe fails after the child closes', async () => {
    const f = fixture();
    f.child.emit('exit', 1, null);
    f.child.emit('close', 1, null);
    f.pipe.emit('error', new Error('pipe failed'));
    await expect(f.result).rejects.toThrow('exit 1');
    expectReleased(f);
  });

  it('preserves the exit signal after drainage without a complete receipt', async () => {
    const f = fixture();
    f.pipe.write(ACCEPTED.slice(0, 5));
    f.pipe.end();
    f.child.emit('exit', null, 'SIGTERM');
    f.child.emit('close', null, 'SIGTERM');
    await expect(f.result).rejects.toThrow('signal SIGTERM');
    expectReleased(f);
  });

  it('refuses a receipt line that is no outcome', async () => {
    const f = fixture();
    f.pipe.write('{"ok":false}\n');
    await expect(f.result).rejects.toThrow('Malformed');
    expectReleased(f);
  });

  it('refuses pipe closure without acceptance', async () => {
    const f = fixture();
    f.pipe.end();
    await once(f.pipe, 'close');
    f.child.emit('close', null, null);
    await expect(f.result).rejects.toThrow('No receipt');
    expectReleased(f);
  });

  it('bounds confirmation without killing the child', async () => {
    jest.useFakeTimers();
    const f = fixture();
    const kill = spyOn(f.child, 'kill');
    let settled = false;
    const done = (): void => {
      settled = true;
    };
    void f.result.then(done, done);
    jest.advanceTimersByTime(59_999);
    await Promise.resolve();
    expect(settled).toBe(false);
    jest.advanceTimersByTime(1);
    await expect(f.result).rejects.toThrow('inspect the run before retrying');
    expect(kill).not.toHaveBeenCalled();
    expectReleased(f);
  });

  it('reports the exit when the pipe is still open at the confirmation timeout', async () => {
    jest.useFakeTimers();
    const f = fixture();
    let settled = false;
    const done = (): void => {
      settled = true;
    };
    void f.result.then(done, done);
    f.child.emit('exit', 1, null);
    f.child.emit('close', 1, null);
    jest.advanceTimersByTime(59_999);
    await Promise.resolve();
    expect(settled).toBe(false);
    jest.advanceTimersByTime(1);
    await expect(f.result).rejects.toThrow('exit 1');
    expectReleased(f);
  });

  it('consumes the marker and sends only once, even if delivery fails', () => {
    process.env[DETACHED_RESUME_RECEIPT_ENV] = '1';
    const error = Object.assign(new Error('closed pipe'), { code: 'EPIPE' });
    const write = spyOn(fs, 'writeFileSync').mockImplementation(() => {
      throw error;
    });
    const close = spyOn(fs, 'closeSync').mockImplementation(() => {});
    const report = mock(() => {});
    try {
      const notify = consumeDetachedResumeReceiptRequest(report);
      expect(process.env[DETACHED_RESUME_RECEIPT_ENV]).toBeUndefined();
      expect(notify).toBeDefined();
      notify?.({ ok: true });
      notify?.({ ok: true });
      expect(write).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenCalledWith(error);
    } finally {
      write.mockRestore();
      close.mockRestore();
    }
  });
});

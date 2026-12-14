/**
 * The receipt a detached resume owner sends its launcher: one JSON line on a pipe, saying the
 * run continues (`{ ok: true }`, once the engine admitted it) or why it was refused before
 * anything changed (`{ ok: false, refusal }`). The launcher answers the `run_resume`
 * operation with it, so a refusal the child meets reads the same as one the launcher met.
 */
import type { ChildProcess } from 'node:child_process';
import { closeSync, writeFileSync } from 'node:fs';
import type { Readable } from 'node:stream';
import {
  runContinuationSchema,
  type RunContinuation,
} from '@archon/core/operations/run-resume-refusal';

export const DETACHED_RESUME_RECEIPT_ENV = 'ARCHON_DETACHED_RESUME_RECEIPT';
export const DETACHED_RESUME_RECEIPT_FD = 3;
export const DETACHED_RESUME_CONFIRMATION_MS = 60_000;

/** The line the child writes for `outcome`. */
export function detachedResumeReceipt(outcome: RunContinuation): string {
  return `${JSON.stringify(outcome)}\n`;
}

export function waitForDetachedResumeReceipt(
  child: ChildProcess,
  pipe: Readable,
  exitError: (code: number | null, signal: NodeJS.Signals | null) => Error
): Promise<RunContinuation> {
  return new Promise((resolve, reject) => {
    let received = '';
    let exit: Error | undefined;
    const cleanup = (): void => {
      clearTimeout(timer);
      child.off('close', onClose);
      pipe.off('data', onData);
      pipe.off('error', onError);
      pipe.off('close', onPipeClose);
      pipe.destroy();
      child.unref();
    };
    const settle = (outcome: RunContinuation | Error): void => {
      cleanup();
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    };
    const onError = (error: Error): void => {
      settle(exit ?? error);
    };
    const onData = (chunk: Buffer | string): void => {
      received += chunk.toString();
      const end = received.indexOf('\n');
      if (end === -1) return;
      let parsed: ReturnType<typeof runContinuationSchema.safeParse> | undefined;
      try {
        parsed = runContinuationSchema.safeParse(JSON.parse(received.slice(0, end)));
      } catch {
        parsed = undefined;
      }
      settle(
        parsed?.success === true
          ? parsed.data
          : new Error('Malformed detached resume acceptance receipt.')
      );
    };
    // Bun emits child close at exit without waiting for an extra stdio pipe, so the
    // exit error waits for the receipt pipe to close: a receipt sent before exit wins.
    const onPipeClose = (): void => {
      if (exit) settle(exit);
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      exit = exitError(code, signal);
      if (pipe.closed) settle(exit);
    };
    const timer = setTimeout(() => {
      settle(
        exit ??
          new Error(
            'Detached resume acceptance was not confirmed within 60 seconds. The child may still continue; inspect the run before retrying.'
          )
      );
    }, DETACHED_RESUME_CONFIRMATION_MS);
    child.once('close', onClose);
    pipe.on('data', onData);
    pipe.once('error', onError);
    pipe.once('close', onPipeClose);
  });
}

/**
 * The child's side: undefined unless its launcher asked for a receipt. The first outcome sent
 * is the receipt; later ones are ignored, so a refusal met after acceptance is not sent.
 */
export function consumeDetachedResumeReceiptRequest(
  onError: (error: unknown) => void
): ((outcome: RunContinuation) => void) | undefined {
  const requested = process.env[DETACHED_RESUME_RECEIPT_ENV] === '1';
  Reflect.deleteProperty(process.env, DETACHED_RESUME_RECEIPT_ENV);
  if (!requested) return undefined;
  let sent = false;
  return outcome => {
    if (sent) return;
    sent = true;
    try {
      writeFileSync(DETACHED_RESUME_RECEIPT_FD, detachedResumeReceipt(outcome));
    } catch (error) {
      // Admission already committed: losing the launcher must not stop execution.
      onError(error);
    } finally {
      try {
        closeSync(DETACHED_RESUME_RECEIPT_FD);
      } catch (error) {
        onError(error);
      }
    }
  };
}

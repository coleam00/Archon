/**
 * Reads the body of a signed webhook delivery, for every address that takes one: as the bytes the
 * signature covers, and never more of them than the caller allows.
 */
import { createLogger } from '@archon/paths';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('webhook-body');
  return cachedLog;
}

interface BodyLimits {
  maxBytes: number;
  /** Ends the read as `read_failed` when it aborts, also while no byte arrives. */
  signal?: AbortSignal;
}

type BodyNotRead = { kind: 'too_large' } | { kind: 'read_failed'; error: unknown };

type BoundedBody = { kind: 'ok'; bytes: Uint8Array } | BodyNotRead;

type SignedBody = { kind: 'ok'; body: string } | { kind: 'invalid_utf8' } | BodyNotRead;

async function cancelBody(
  body: Pick<ReadableStreamDefaultReader<Uint8Array>, 'cancel'>
): Promise<void> {
  try {
    await body.cancel();
  } catch (error) {
    getLog().warn({ err: error }, 'webhook_body_cancel_failed');
  }
}

async function readBoundedBody(request: Request, limits: BodyLimits): Promise<BoundedBody> {
  const declaredLength = Number(request.headers.get('content-length'));
  if (Number.isSafeInteger(declaredLength) && declaredLength > limits.maxBytes) {
    if (request.body) await cancelBody(request.body);
    return { kind: 'too_large' };
  }

  return readBodyStream(request.body, limits);
}

async function readBodyStream(
  body: ReadableStream<Uint8Array> | null,
  { maxBytes, signal }: BodyLimits
): Promise<BoundedBody> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (body) {
    const reader = body.getReader();
    // Cancelling settles a read that still waits for bytes, as if the body had ended.
    const abort = (): void => void cancelBody(reader);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      while (signal?.aborted !== true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await cancelBody(reader);
          return { kind: 'too_large' };
        }
        chunks.push(value);
      }
    } catch (error) {
      return { kind: 'read_failed', error };
    } finally {
      signal?.removeEventListener('abort', abort);
      reader.releaseLock();
    }
    if (signal?.aborted === true) return { kind: 'read_failed', error: signal.reason };
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: 'ok', bytes };
}

export async function readSignedBody(request: Request, limits: BodyLimits): Promise<SignedBody> {
  const body = await readBoundedBody(request, limits);
  if (body.kind !== 'ok') return body;
  try {
    // Signatures cover bytes: preserve the BOM and reject lossy UTF-8 decoding.
    return {
      kind: 'ok',
      body: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body.bytes),
    };
  } catch {
    return { kind: 'invalid_utf8' };
  }
}

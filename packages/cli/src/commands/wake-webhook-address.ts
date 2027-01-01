/**
 * The wake watcher's webhook address: one path on a port of its own, which an operator can open
 * to the internet without opening `archon serve`. A signed delivery there rings for a read and
 * does nothing else (`SourceDeliveries.ring`).
 *
 * Strangers are told from the sender before any body is read, by a key in the path. Nothing else
 * in a request can do that: behind a tunnel every request can come from one client address, and
 * anyone can make GitHub's own machines send a delivery here. So there is no counter a flood
 * could fill. The key only keeps the address cheap; the signature is what protects the install.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { WebhookAddressState } from '@archon/core/workflows/event-watchers';
import type { SourceDeliveries } from '@archon/core/workflows/source-deliveries';
import { readSignedBody } from '@archon/core/utils/signed-body';
import { createLogger } from '@archon/paths';
import { archonEnvFiles } from '@archon/paths/env-loader';

const log = createLogger('cli.wake');

/**
 * A GitHub title, body or comment holds 65,536 characters, at most 4 bytes each. Two such texts
 * and the objects around them fit. GitHub's own ceiling for a delivery is 25 MB.
 */
const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** GitHub gives up on a delivery after 10 seconds, so a body it still sends comes well before. */
const BODY_TIMEOUT_MS = 5_000;
/** Bodies read at once, which bounds their memory at 128 MiB. */
const MAX_BODIES = 64;
/** For a connection that sends no complete headers, or nothing at all. */
const IDLE_TIMEOUT_SECONDS = 10;

const KEY = /^[A-Za-z0-9_-]{32,}$/;

export interface WebhookAddressConfig {
  hostname: string;
  port: number;
  key: string;
}

type Problem = NonNullable<WebhookAddressState['problem']>;

/** What the environment asks for: nothing, an address, or one that cannot be as it is written. */
export function webhookAddressConfig(
  env: NodeJS.ProcessEnv
): WebhookAddressConfig | { problem: Problem } | undefined {
  const { ARCHON_WEBHOOK_PORT, ARCHON_WEBHOOK_KEY: key = '', ARCHON_WEBHOOK_HOST } = env;
  if (!ARCHON_WEBHOOK_PORT) return undefined;
  const port = Number(ARCHON_WEBHOOK_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    return {
      problem: problem(
        'ARCHON_WEBHOOK_PORT is not a port',
        'set ARCHON_WEBHOOK_PORT to a number from 1 to 65535'
      ),
    };
  if (!KEY.test(key))
    return {
      problem: problem(
        'ARCHON_WEBHOOK_KEY is not set to 32 or more letters, digits, - or _',
        'set ARCHON_WEBHOOK_KEY to the output of: openssl rand -hex 32'
      ),
    };
  return { hostname: ARCHON_WEBHOOK_HOST || '127.0.0.1', port, key };
}

function problem(why: string, fix: string): Problem {
  const { user } = archonEnvFiles();
  return { file: user, reason: `the webhook address is off: ${why}`, fix: `${fix}, in ${user}` };
}

export interface WebhookAddress {
  /** Listen, unless it does already. What stops it is in `state`, never thrown. */
  ensure(): void;
  state(): WebhookAddressState;
  stop(): Promise<void>;
}

const digest = (text: string): Buffer => createHash('sha256').update(text).digest();

/** The one answer to everything but a verified delivery, so it says nothing of why. */
const refusal = (): Response =>
  new Response('Not found', { status: 404, headers: { connection: 'close' } });

/** The address `config` asks for. It does not listen before `ensure`. */
export function createWebhookAddress(
  config: WebhookAddressConfig | { problem: Problem },
  sources: Pick<SourceDeliveries, 'ring'>,
  bodyTimeoutMs = BODY_TIMEOUT_MS
): WebhookAddress {
  if ('problem' in config)
    return { ensure: () => undefined, state: () => config, stop: async () => undefined };
  const { hostname, port, key } = config;
  const expected = digest(key);

  /** The source a request names on the one path there is, or undefined for any other request. */
  const sourceNamed = (request: Request): string | undefined => {
    try {
      const [root, prefix, sentKey, source, ...rest] = new URL(request.url).pathname.split('/');
      if (request.method !== 'POST' || root !== '' || prefix !== 'webhooks') return undefined;
      if (!sentKey || !source || rest.length > 0) return undefined;
      if (!timingSafeEqual(digest(sentKey), expected)) return undefined;
      return decodeURIComponent(source);
    } catch {
      // A `Host` or a source that no URL can hold. Thrown on, Bun would answer by itself, read
      // the body to its end and print the address with the key.
      return undefined;
    }
  };

  // The bodies being read, oldest first.
  const reading = new Set<AbortController>();
  /** The request's body, or undefined when it is not one to take. */
  const bodyOf = async (request: Request): Promise<string | undefined> => {
    // The newcomer always gets a place: a flood of stalled bodies then pushes itself out.
    const [oldest] = reading;
    if (oldest && reading.size >= MAX_BODIES) {
      oldest.abort();
      reading.delete(oldest);
    }
    const read = new AbortController();
    reading.add(read);
    const timer = setTimeout(() => {
      read.abort();
    }, bodyTimeoutMs);
    try {
      const body = await readSignedBody(request, {
        maxBytes: MAX_BODY_BYTES,
        signal: read.signal,
      });
      return body.kind === 'ok' ? body.body : undefined;
    } finally {
      clearTimeout(timer);
      reading.delete(read);
    }
  };

  const answer = async (request: Request): Promise<Response> => {
    const sourceInstanceId = sourceNamed(request);
    if (sourceInstanceId === undefined) return refusal();
    const body = await bodyOf(request);
    if (body === undefined) return refusal();
    try {
      const outcome = await sources.ring(sourceInstanceId, {
        body,
        headers: Object.fromEntries(request.headers.entries()),
        receivedAt: new Date().toISOString(),
      });
      if (outcome === 'refused') return refusal();
      return outcome === 'rung'
        ? new Response('OK')
        : new Response('Malformed payload', { status: 400 });
    } catch (error) {
      log.error({ err: error as Error, sourceInstanceId }, 'wake.webhook_ring_failed');
      return new Response('Internal server error', { status: 500 });
    }
  };

  let server: Bun.Server<undefined> | undefined;
  let state: WebhookAddressState = {};
  return {
    ensure() {
      if (server !== undefined) return;
      try {
        server = Bun.serve({
          hostname,
          port,
          fetch: answer,
          development: false,
          idleTimeout: IDLE_TIMEOUT_SECONDS,
          // Bun answers 413 by itself to a larger declared size, before the key is checked.
          maxRequestBodySize: Number.MAX_SAFE_INTEGER,
        });
        state = { url: server.url.origin };
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        state = {
          problem: problem(
            `it cannot listen on ${hostname}:${String(port)}: ${why}`,
            'stop what uses the port, such as a second watcher, or set another ARCHON_WEBHOOK_PORT or ARCHON_WEBHOOK_HOST'
          ),
        };
      }
    },
    state: () => state,
    async stop() {
      await server?.stop(true);
    },
  };
}

/**
 * Telemetry transport: batches events, posts them to PostHog's batch endpoint and flushes at
 * exit. Fire-and-forget: a failed batch is dropped, never retried, and nothing here throws or
 * keeps the process alive. Errors log at debug, with the first network failure on a custom
 * POSTHOG_HOST also logged at warn.
 */
import { tellOperator } from './operator-warning';
import { BUNDLED_VERSION } from './bundled-build';
import { createLogger } from './logger';
import { getApiKey, getHost, getTelemetryId, isTelemetryDisabled } from './telemetry-consent';
import { collectMachineProperties, PRIVACY_INVARIANTS } from './telemetry-events';
import type { EventProperties } from './telemetry-events';

// Leave room for warm CLI startup within the 150 ms help budget.
const TELEMETRY_SHUTDOWN_TIMEOUT_MS = 75;
const FLUSH_AT = 20;
const FLUSH_INTERVAL_MS = 10_000;
const REQUEST_TIMEOUT_MS = 10_000;

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('telemetry');
  return cachedLog;
}

/** One event as PostHog's batch endpoint takes it. */
interface WireEvent {
  distinct_id: string;
  event: string;
  properties: EventProperties;
  timestamp: string;
  uuid: string;
}

interface Sender {
  apiKey: string;
  /** Machine context, the same for every event of the process. */
  machine: EventProperties;
  pending: WireEvent[];
  sending: Set<Promise<void>>;
  timer: ReturnType<typeof setTimeout> | undefined;
  abort: AbortController;
}

/** `undefined` = no event yet; `null` = telemetry is off for this process. */
let sender: Sender | null | undefined;

function createSender(): Sender | null {
  const apiKey = isTelemetryDisabled() ? null : getApiKey();
  if (apiKey === null) return null;
  return {
    apiKey,
    machine: collectMachineProperties(),
    pending: [],
    sending: new Set(),
    timer: undefined,
    abort: new AbortController(),
  };
}

/**
 * Self-hosters who override POSTHOG_HOST need feedback when they typo a URL, so on a custom
 * host the first failure in a process is logged at `warn` and later ones at `debug`. On the
 * default host every failure stays at `debug`: being offline or firewalled is no news.
 */
let firstFailureLogged = false;
function logFetchFailure(ctx: { status?: number; err?: Error }, event: string): void {
  if (process.env.POSTHOG_HOST !== undefined && !firstFailureLogged) {
    firstFailureLogged = true;
    getLog().warn(
      { ...ctx, host: getHost() },
      `${event} (first failure shown; subsequent suppressed to debug)`
    );
    tellOperator(
      `Telemetry could not be sent to ${getHost()}: ${ctx.err?.message ?? `it answered ${String(ctx.status)}`}`
    );
    return;
  }
  getLog().debug(ctx, event);
}

async function post(current: Sender, batch: WireEvent[]): Promise<void> {
  try {
    const response = await fetch(`${getHost().replace(/\/+$/, '')}/batch/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': `archon/${BUNDLED_VERSION}`,
      },
      body: JSON.stringify({
        api_key: current.apiKey,
        batch,
        sent_at: new Date().toISOString(),
      }),
      signal: AbortSignal.any([current.abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
    if (!response.ok) {
      logFetchFailure({ status: response.status }, 'telemetry.http_non_2xx_suppressed');
    }
  } catch (error) {
    logFetchFailure({ err: error as Error }, 'telemetry.fetch_failed_suppressed');
  }
}

function flush(current: Sender): void {
  clearTimeout(current.timer);
  current.timer = undefined;
  if (current.pending.length === 0) return;
  const request = post(current, current.pending.splice(0));
  current.sending.add(request);
  void request.then(() => current.sending.delete(request));
}

/**
 * Queue one event: never awaited, never throws. A batch goes out when it is full or 10 seconds
 * after its first event. Properties are built only when telemetry is on, inside the same error
 * policy.
 */
export function sendEvent(event: string, buildProperties: () => EventProperties): void {
  try {
    if (sender === undefined) sender = createSender();
    if (sender === null) return;
    const current = sender;
    current.pending.push({
      distinct_id: getTelemetryId(),
      event,
      properties: {
        ...current.machine,
        ...PRIVACY_INVARIANTS,
        ...buildProperties(),
        $lib: 'archon',
        $lib_version: BUNDLED_VERSION,
        $geoip_disable: true,
      },
      timestamp: new Date().toISOString(),
      uuid: Bun.randomUUIDv7(),
    });
    if (current.pending.length >= FLUSH_AT) {
      flush(current);
    } else if (current.timer === undefined) {
      current.timer = setTimeout(() => {
        flush(current);
      }, FLUSH_INTERVAL_MS);
      current.timer.unref();
    }
  } catch (error) {
    getLog().debug({ err: error as Error }, 'telemetry.capture_failed');
  }
}

/** Sends until nothing is left, events captured meanwhile included. */
async function drain(current: Sender): Promise<void> {
  while (current.pending.length > 0 || current.sending.size > 0) {
    flush(current);
    await Promise.all(current.sending);
  }
}

/**
 * Best-effort exit flush. Slow ingestion drops pending events after 75 ms;
 * telemetry must not hold up CLI exit or server shutdown. Tests may override the
 * budget to wait for delivery rather than exercise best-effort exit behavior.
 */
export async function shutdownTelemetry(timeoutMs = TELEMETRY_SHUTDOWN_TIMEOUT_MS): Promise<void> {
  const current = sender;
  if (!current) return;
  const deadline = Promise.withResolvers<void>();
  const timer = setTimeout(deadline.resolve, timeoutMs);
  await Promise.race([drain(current), deadline.promise]);
  clearTimeout(timer);
  // A request left running would keep the process alive.
  current.abort.abort();
  if (sender === current) sender = undefined;
}

/** @internal reset by `resetTelemetryForTests` */
export function resetTransportForTests(): void {
  sender = undefined;
  firstFailureLogged = false;
}

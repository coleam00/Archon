/**
 * The test network guard: in a test run, a request to any host other than loopback is
 * refused before it leaves the process, and recorded.
 *
 * Why (#2186, #6995): a test that forgets a stub reaches the real host. For a platform API
 * that is an intermittent CI timeout; for a model provider it is a paid request through the
 * login of whatever machine runs the suite, and the test can still pass.
 *
 * `scripts/test-preload.ts` sets `ARCHON_TEST_NETWORK=blocked`, installs the guard, raises
 * recorded refusals from `afterEach` (code under test may swallow its own network errors),
 * and passes `network-guard-preload.ts` to every Bun child through `BUN_OPTIONS`. A child has
 * no `afterEach`: there the refusal is only the thrown error. The compiled Claude Code binary
 * is a Bun program and loads the preload too, so its model call is refused in that process.
 * The Codex binary is native: its app-server spawner refuses to start it instead
 * (`refuseIfNetworkBlocked`).
 *
 * Allowed without an opt-in: loopback (`127.0.0.0/8`, `::1`, `localhost`) and local sockets (a
 * unix socket or Windows named pipe path), which fixtures, IPC and run-owner endpoints use.
 * A test that needs the network calls `allowNetwork()` from `@archon/paths/test-utils`.
 *
 * Known limits; do not read this as proof that no test reaches the network:
 * 1. It traps `fetch`, `http`/`https` `request` and `get`, `net.connect`/`createConnection`,
 *    `tls.connect` and `Bun.connect`, all as properties. `Bun.fetch` cannot be replaced, and a
 *    named import of a built-in (`import { request } from 'node:https'`) keeps the original:
 *    Bun does not refresh named built-in exports.
 * 2. A child is covered only when its environment keeps `BUN_OPTIONS` and
 *    `ARCHON_TEST_NETWORK`: one started with an environment of its own, or with `BUN_OPTIONS`
 *    cleared (the Windows run-job escape broker), is not. Nor is a native program other than Codex.
 * 3. Blame is per `afterEach`: a refusal from `beforeAll` or `afterAll` is raised by a
 *    neighbouring test, and one after the last `afterEach` of a file is dropped.
 */

export const NETWORK_GUARD_ENV = 'ARCHON_TEST_NETWORK';

const OPT_IN =
  'A test that needs the network calls allowNetwork() from @archon/paths/test-utils; ' +
  'otherwise stub the client, or serve a fixture on 127.0.0.1.';

const violations: string[] = [];

/** True while the guard refuses non-local requests: in a test run that did not opt in. */
export function networkBlocked(): boolean {
  return process.env[NETWORK_GUARD_ENV] === 'blocked';
}

/**
 * Throws when the guard is on. For a program the guard cannot reach once it runs, such as
 * the native Codex binary, called before it starts.
 */
export function refuseIfNetworkBlocked(what: string): void {
  if (networkBlocked()) throw refusal(what);
}

/** The refusals recorded since the last call, for the test preload's `afterEach`. */
export function takeNetworkViolations(): string[] {
  return violations.splice(0, violations.length);
}

function refusal(target: string): Error {
  violations.push(target);
  return new Error(`Test network guard (${NETWORK_GUARD_ENV}) refused ${target}. ${OPT_IN}`);
}

function isLoopback(host: string | undefined): boolean {
  if (host === undefined || host === '') return true; // Node's default host is localhost.
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (bare === 'localhost') return true;
  const { isIP } = require('node:net') as typeof import('node:net');
  if (isIP(bare) === 4) return bare.startsWith('127.');
  if (isIP(bare) !== 6) return false;
  // The URL parser writes every spelling of an IPv6 address the same way: `::1`, and an
  // IPv4-mapped loopback (`::ffff:127.x.y.z`) as `::ffff:7fxx:...`.
  const canonical = new URL(`http://[${bare}]`).hostname;
  return canonical === '[::1]' || canonical.startsWith('[::ffff:7f');
}

/** Throws for a remote destination while the guard is on; `undefined` host means local. */
function check(kind: string, host: string | undefined, port: unknown): void {
  if (!networkBlocked() || isLoopback(host)) return;
  const target = `${kind} ${String(host)}${port === undefined || port === '' ? '' : `:${String(port)}`}`;
  throw refusal(target);
}

type RequestOptions = Record<string, unknown>;
const isObject = (value: unknown): value is RequestOptions =>
  typeof value === 'object' && value !== null && !(value instanceof URL);
const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;
const hostOf = (options: RequestOptions): string | undefined =>
  text(options.hostname) ?? text(options.host);

/** `http.request(url?, options?, cb?)`: a URL first, options first, or both. */
function checkHttp(kind: string, args: unknown[]): void {
  const [first, second] = args;
  const options = isObject(first) ? first : isObject(second) ? second : {};
  if (text(options.socketPath) !== undefined) return;
  if (typeof first === 'string' || first instanceof URL) {
    const url = new URL(first);
    check(kind, hostOf(options) ?? url.hostname, url.port || undefined);
    return;
  }
  check(kind, hostOf(options), options.port);
}

/** `net.connect(options | port | path, host?)`; `tls.connect` takes the same leading forms. */
function checkSocket(kind: string, args: unknown[]): void {
  const [first, second, third] = args;
  if (isObject(first)) {
    if (text(first.path) !== undefined || first.socket !== undefined) return;
    check(kind, hostOf(first), first.port);
    return;
  }
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    check(kind, text(second) ?? (isObject(second) ? hostOf(second) : undefined), first);
    // `tls.connect(port, host, options)` takes its host from the options when `host` is unset.
    if (isObject(third)) check(kind, hostOf(third), first);
  }
  // A non-numeric string is a local socket path.
}

type FetchTarget = Parameters<typeof globalThis.fetch>[0];

/** The remote URL a fetch would reach, or undefined for a local or non-network one. */
function remoteFetchUrl(
  input: FetchTarget,
  init?: RequestInit & { unix?: string }
): URL | undefined {
  if (init?.unix !== undefined) return undefined;
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return undefined;
  return isLoopback(url.hostname) ? undefined : url;
}

function method(input: FetchTarget, init?: RequestInit): string {
  if (init?.method !== undefined) return init.method;
  if (typeof input !== 'string' && !(input instanceof URL)) return input.method;
  return 'GET';
}

let installed = false;

/**
 * Wraps every entry point listed above, once per process. Each wrapper checks the guard on
 * every call, so `allowNetwork()` takes effect without reinstalling.
 */
export function installNetworkGuard(): void {
  if (installed) return;
  installed = true;
  // Required, not imported: the preload must patch the module objects other code reads.
  const http = require('node:http') as typeof import('node:http');
  const https = require('node:https') as typeof import('node:https');
  const net = require('node:net') as typeof import('node:net');
  const tls = require('node:tls') as typeof import('node:tls');

  const realFetch = globalThis.fetch;
  globalThis.fetch = Object.assign((input: FetchTarget, init?: RequestInit): Promise<Response> => {
    const url = networkBlocked() ? remoteFetchUrl(input, init) : undefined;
    if (url !== undefined) return Promise.reject(refusal(`${method(input, init)} ${url.href}`));
    return realFetch(input, init);
  }, realFetch) as typeof globalThis.fetch;

  for (const [name, module] of [
    ['http', http],
    ['https', https],
  ] as const) {
    for (const fn of ['request', 'get'] as const) {
      const real = module[fn] as (...args: unknown[]) => unknown;
      Object.assign(module, {
        [fn]: (...args: unknown[]): unknown => {
          checkHttp(`${name}.${fn}`, args);
          return real.apply(module, args);
        },
      });
    }
  }
  for (const [name, module, fns] of [
    ['net', net, ['connect', 'createConnection']],
    ['tls', tls, ['connect']],
  ] as const) {
    for (const fn of fns) {
      const real = (module as unknown as Record<string, (...args: unknown[]) => unknown>)[fn];
      Object.assign(module, {
        [fn]: (...args: unknown[]): unknown => {
          checkSocket(`${name}.${fn}`, args);
          return real.apply(module, args);
        },
      });
    }
  }
  const realConnect = Bun.connect;
  Bun.connect = ((options: Bun.TCPSocketConnectOptions | Bun.UnixSocketOptions) => {
    if (!('unix' in options)) check('Bun.connect', options.hostname, options.port);
    return realConnect(options as Bun.TCPSocketConnectOptions);
  }) as typeof Bun.connect;
}

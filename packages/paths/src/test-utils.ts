/**
 * Filesystem, logging and environment helpers shared by tests across packages.
 *
 * This module is test-only. Nothing in `src/` imports it; it lives here because
 * `@archon/paths` is the one package every consumer of these helpers already depends on.
 */
import { afterAll, afterEach, beforeAll, beforeEach, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { format } from 'node:util';
import pino from 'pino';
import { ARCHON_HOME_INPUT_KEYS } from './home-paths';
import { type LogDestination, rootLogger, setLogSink } from './logger';
import { NETWORK_GUARD_ENV } from './network-guard';
import { restoreWrite } from './writable-tree';

/** Poll `processHasExited(pid)` to wait for an exit: `kill(pid, 0)` reads a zombie as alive. */
export { processHasExited } from './plugin-process';

/**
 * The default per-test budget on every platform: `bun test` runs there with `--timeout` set to this
 * instead of Bun's 5 s default (see `scripts/bun-test-command.ts`).
 *
 * This is an attributed runner-floor residual, not headroom for slow tests: on the 4-vCPU
 * `windows-latest` VM a child that touches the OS disk while it is saturated (Windows' own
 * background maintenance reads it too) can take seconds regardless of which test issued it
 * (coleam00/Archon#3294). The Windows leg keeps test temp on the runner's local disk for that
 * reason (`.github/workflows/test.yml`). A wait inside a test should be bounded by this
 * budget, not by a shorter timer of its own.
 */
export const DEFAULT_TEST_TIMEOUT_MS = 20_000;

/**
 * An explicit per-test budget that never undercuts the runner default.
 *
 * `--timeout` only sets the default, so a raw `it(name, fn, 10_000)` replaces the 20 s
 * default with 10 s and reopens the stalls the floor absorbs. Pass a budget at
 * or below the floor through here; a budget above it is safe as a plain number.
 */
export function testTimeout(ms: number): number {
  return Math.max(ms, DEFAULT_TEST_TIMEOUT_MS);
}

/** Attempts before a stuck tree is reported as a leak rather than retried again. */
const MAX_ATTEMPTS = 10;
const RETRY_DELAY_MS = 50;

/**
 * Codes meaning "something still holds this tree", not "this can never be removed".
 *
 * The first five are the set Node documents for `rm`'s own `maxRetries`. `EFAULT` is the
 * odd one: Bun's `rm` has mapped OS errors it cannot classify onto `EFAULT`, so an
 * ordinary lock arrived wearing a code that reads as a bad pointer. On Bun 1.3.11 the
 * macOS probe described below (a genuine `EPERM` from the `uchg` flag, released after
 * 300 ms) surfaced as `EFAULT`, and only this entry made the retry work. On Bun 1.4.2 and
 * 1.4.5 the same probe reports `EPERM`. `EFAULT` stays listed because it is the signature
 * these cleanups failed with on Windows CI (#2306), which has not been re-measured.
 *
 * Because Bun collapses unmapped errors onto `EFAULT`, this set cannot be exhaustive in
 * either direction; a permanently unremovable tree may also arrive as `EFAULT` and simply
 * costs the full retry budget before it is reported. That is acceptable because both
 * paths end the same way — see `removeTempTree`.
 */
const TRANSIENT_CODES = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM', 'EFAULT']);

/**
 * Remove a test temp tree, retrying while the OS still holds a handle inside it.
 *
 * A just-exited child process, or the test's own preceding async writes, can leave a
 * handle open for a short window after the work that created it finished. Windows is
 * where this actually bites: an unretried cleanup there fails the test that just passed
 * (#2306).
 *
 * The retry is written out rather than delegated to `rm`'s own `maxRetries`/`retryDelay`
 * because **Bun accepts those options and ignores them**. Measured on Bun 1.3.11 and again
 * on 1.4.5: against a tree holding one file locked with the macOS `uchg` flag (unlink
 * returns EPERM, which is in the retry set Node documents),
 * `rm(..., { maxRetries: 10, retryDelay: 50 })` rejects in 0 to 2 ms, while the same call
 * on node v25.6.1 retries for ~300 ms and succeeds once the flag clears. `rmSync` behaves
 * the same way. Switching back to the built-in options is safe only once Bun actually
 * honors them.
 *
 * Failing to delete a scratch directory is not a test failure, so a tree that never comes
 * free warns instead of throwing — but it does warn, so a genuine leak stays visible. An
 * error outside `TRANSIENT_CODES` takes that same exit immediately rather than retrying
 * against a condition that will not clear. (`force: true` already absorbs "already gone".)
 * A tree refused for any reason first gets write back through `restoreWrite`, once: a test
 * that published a workflow source leaves a sealed, read-only tree behind.
 */
export async function removeTempTree(path: string): Promise<void> {
  let restored = false;
  for (let attempt = 1; ; attempt++) {
    try {
      await rm(path, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // A published workflow source is sealed read-only, and Bun's `rm` reports a sealed
      // tree under more than one code (EACCES, ENOTEMPTY). Give write back once, on the
      // first failure, and retry; a tree that still refuses is reported like any other.
      if (!restored) {
        restored = true;
        await restoreWrite(path).catch(() => undefined);
        continue;
      }
      if (attempt >= MAX_ATTEMPTS || code === undefined || !TRANSIENT_CODES.has(code)) {
        console.warn(`temp cleanup failed for ${path}: ${String(error)}`);
        return;
      }
      await Bun.sleep(RETRY_DELAY_MS);
    }
  }
}

/**
 * Track temp roots for teardown, and register the `afterEach` that removes them.
 *
 * Call once at module scope and pass every root through the returned function as it is
 * created:
 *
 * ```ts
 * const trackTempRoot = trackTempRoots();
 * const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'fixture-')));
 * ```
 *
 * Registering at creation rather than removing at the end of the test body is the point:
 * a trailing removal runs only when every assertion above it passed, so the tests most
 * worth diagnosing are exactly the ones that leak their fixture. It also keeps the
 * removal off the test's own time budget.
 *
 * The invariant is "every root this file created gets torn down", and it holds only while
 * roots are created through one helper that tracks them. A test that calls `mkdtemp`
 * inline instead leaks silently, so give each file a single creation helper and route
 * every fixture through it.
 *
 * Not for a teardown that has to do something else first — stopping a child process,
 * closing a database — before the tree can be removed. Splitting that into two hooks
 * makes correctness depend on their registration order, which nothing states and a later
 * edit can invert. Keep those files on one explicit `afterEach` that calls
 * `removeTempTree` in the right sequence.
 */
export function trackTempRoots(): (root: string) => string {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) await removeTempTree(root);
  });
  return root => {
    roots.push(root);
    return root;
  };
}

/**
 * Record the structured lines every child logger writes, through the root logger's
 * stream, while still forwarding them. Pino's stream symbol is a plain `Symbol`, so it
 * must come from the pino instance that built `rootLogger`, which is this package's.
 */
export function captureLogLines(): { lines: Record<string, unknown>[]; restore(): void } {
  const stream = (rootLogger as unknown as Record<symbol, { write: (chunk: string) => unknown }>)[
    pino.symbols.streamSym
  ];
  const write = stream.write;
  const lines: Record<string, unknown>[] = [];
  stream.write = (chunk: string): unknown => {
    lines.push(JSON.parse(chunk) as Record<string, unknown>);
    return write.call(stream, chunk);
  };
  return {
    lines,
    restore: (): void => {
      stream.write = write;
    },
  };
}

const STUB_LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const;

/**
 * Route a stub logger's calls through a real Pino logger at `trace` and record each
 * emitted line. A secret check must read these lines rather than the stub's call
 * arguments: `JSON.stringify` drops an `Error`'s message and stack, while the
 * production `err` serializer emits both.
 */
export function captureStubLogOutput(
  logger: Record<(typeof STUB_LOG_LEVELS)[number], (...args: never[]) => unknown>
): { output(): string; restore(): void } {
  const lines: string[] = [];
  // Lines still reach the sink this one replaces, so an enclosing `captureOutput` sees them.
  const previousSink = setLogSink((line, destination) => {
    lines.push(line);
    previousSink?.(line, destination);
  });
  const realLog = rootLogger.child({}, { level: 'trace' });
  const spies = STUB_LOG_LEVELS.map(level =>
    spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
      (realLog[level] as (...logArgs: unknown[]) => void)(...args);
    }) as never)
  );
  return {
    output: (): string => lines.join(''),
    restore: (): void => {
      for (const spy of spies) spy.mockRestore();
      setLogSink(previousSink);
    },
  };
}

/** Where a piece of captured output came from. */
export type OutputChannel =
  | 'log'
  | 'console.log'
  | 'console.info'
  | 'console.warn'
  | 'console.error'
  | 'console.debug'
  | 'stdout'
  | 'stderr'
  /** Text a test hands over itself: what a path returned or threw, an HTTP body. */
  | 'returned';

const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;

/**
 * The stream a reader sees each write on: `returned` for text a test records, otherwise the
 * process stream the write went to.
 */
export type CapturedStream = LogDestination | 'returned';

type CapturedEntry = { channel: OutputChannel; stream: CapturedStream; text: string };

/**
 * Where each `console` method prints in Bun. Log lines are not listed: the logger says where
 * each line goes as it writes it (see `setLogSink`).
 */
const CONSOLE_STREAM: Record<(typeof CONSOLE_METHODS)[number], LogDestination> = {
  log: 'stdout',
  info: 'stdout',
  debug: 'stdout',
  warn: 'stderr',
  error: 'stderr',
};

/** The entries of every capture not yet restored; each write goes to all of them. */
const openCaptures = new Set<CapturedEntry[]>();

export interface CapturedOutput {
  /** Each capture in write order. */
  readonly entries: readonly CapturedEntry[];
  /**
   * Add text the process did not print but hands back: an error, a result, a response body.
   * Works after `restore` too.
   */
  record(text: string): void;
  /** The text of `channels` in write order, or of every channel. */
  text(channels?: readonly OutputChannel[]): string;
  restore(): void;
}

/**
 * Capture everything this process prints: log lines as the logger writes them (after
 * redaction), every `console` method, and `process.stdout` and `process.stderr` writes.
 * Nothing reaches the terminal until `restore`.
 *
 * Captures nest: every capture open at the time of a write records it, so a test that wraps a
 * helper which captures for itself (`captureCommand`) still sees everything printed inside it.
 * Everything is put back as it was on restore. Methods are replaced by hand rather than with
 * `spyOn` so a capture also nests inside a test's own spy.
 *
 * A function that kept its own reference to a console method before the capture started
 * (Octokit binds `console.warn` when it loads) still prints past it.
 */
export function captureOutput(): CapturedOutput {
  const entries: CapturedEntry[] = [];
  openCaptures.add(entries);
  const keep = (channel: OutputChannel, stream: CapturedStream, text: string): void => {
    for (const open of openCaptures) open.push({ channel, stream, text });
  };
  const savedSink = setLogSink((line, destination) => keep('log', destination, line));
  const savedConsole = CONSOLE_METHODS.map(method => [method, console[method]] as const);
  for (const method of CONSOLE_METHODS) {
    console[method] = (...args: unknown[]): void =>
      keep(`console.${method}`, CONSOLE_STREAM[method], `${format(...args)}\n`);
  }
  const streams = [
    ['stdout', process.stdout],
    ['stderr', process.stderr],
  ] as const;
  const savedWrites = streams.map(([, stream]) => stream.write);
  for (const [channel, stream] of streams) {
    stream.write = ((
      chunk: string | Uint8Array,
      encodingOrCallback?: unknown,
      callback?: () => void
    ): boolean => {
      keep(
        channel,
        channel,
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      );
      // A writer may await the callback.
      (typeof encodingOrCallback === 'function'
        ? (encodingOrCallback as () => void)
        : callback)?.();
      return true;
    }) as typeof stream.write;
  }
  return {
    entries,
    // Recorded text belongs to this capture even after `restore`, and to any still open.
    record: text => {
      const entry = { channel: 'returned' as const, stream: 'returned' as const, text };
      for (const open of new Set([entries, ...openCaptures])) open.push(entry);
    },
    text: channels =>
      entries
        .filter(entry => !channels || channels.includes(entry.channel))
        .map(entry => entry.text)
        .join(''),
    restore: (): void => {
      openCaptures.delete(entries);
      setLogSink(savedSink);
      for (const [method, original] of savedConsole) console[method] = original;
      streams.forEach(([, stream], index) => {
        stream.write = savedWrites[index] as typeof stream.write;
      });
    },
  };
}

/**
 * All the text an error carries: message, stack, `cause` chain, aggregated errors and own
 * properties such as a subprocess's `stderr`, as the runtime would print it.
 */
export function errorText(error: unknown): string {
  return Bun.inspect(error, { depth: 10 });
}

/** The GitHub token sources the token-hygiene tests drive. */
export type GitHubTokenForm = 'GH_TOKEN' | 'GITHUB_TOKEN' | 'app' | 'user';

const SENTINEL_PREFIX: Record<GitHubTokenForm, string> = {
  GH_TOKEN: 'ghp_',
  GITHUB_TOKEN: 'ghp_',
  // Production branches on the `ghs_` prefix of an installation token.
  app: 'ghs_',
  user: 'ghu_',
};

/**
 * A distinctive token for `form`, different for each `label`. A token registered for masking
 * stays registered for the life of the process, so each case needs its own value: a shared
 * one registered by an earlier case would hide a later case's missing registration.
 *
 * The body is letters and digits only, so the value is the same string raw, as URL userinfo
 * and JSON-escaped, and one `includes` finds every form. That also keeps an App token whole
 * for the redactor's `ghs_` pattern.
 */
export function githubTokenSentinel(form: GitHubTokenForm, label: string): string {
  const body = createHash('sha256').update(`${form}:${label}`).digest('hex').slice(0, 32);
  return `${SENTINEL_PREFIX[form]}ArchonHygiene${body}`;
}

/**
 * Throw when `token` appears in what a reader of any stream sees, naming `where`, the stream
 * and the channel that wrote it whole (or that it was split across writes). Each stream is
 * searched as one text in write order, so a token split across two writes, even through
 * different channels of one stream, is found. The message carries no captured text: a case
 * can hold several tokens, and an excerpt could show one this check is not about (Bun's
 * `expect(...).not.toContain` would print the token itself).
 */
export function assertTokenAbsent(captured: CapturedOutput, token: string, where: string): void {
  for (const stream of new Set(captured.entries.map(entry => entry.stream))) {
    const writes = captured.entries.filter(entry => entry.stream === stream);
    if (
      !writes
        .map(entry => entry.text)
        .join('')
        .includes(token)
    )
      continue;
    const whole = writes.find(entry => entry.text.includes(token));
    const how = whole ? `via ${whole.channel}` : 'split across writes';
    throw new Error(`token leaked on ${where} in ${stream}, ${how}`);
  }
}

let compiledBinarySkipAnnounced = false;

/**
 * Whether tests that build a fresh executable with `bun build --compile` skip on this host.
 *
 * They skip on macOS unless `ARCHON_TEST_COMPILED_BINARIES=1`: running them locally has
 * preceded a stuck `syspolicyd`, after which every new process on the machine queues behind
 * the daemon until a reboot. CI runs on Linux and Windows, so it always runs them. Bun
 * reports a skipped test only as a count, so the first skip in a process says why on stderr.
 */
export function skipCompiledBinaryTests(): boolean {
  const skip = process.platform === 'darwin' && process.env.ARCHON_TEST_COMPILED_BINARIES !== '1';
  if (skip && !compiledBinarySkipAnnounced) {
    compiledBinarySkipAnnounced = true;
    console.warn(
      'Skipping tests that compile a binary with `bun build --compile` on macOS; set ARCHON_TEST_COMPILED_BINARIES=1 to run them.'
    );
  }
  return skip;
}

/**
 * Environment variables the `@archon/paths` path functions read: the home inputs plus
 * the other path variables.
 */
const PATH_ENV_VARS = [...ARCHON_HOME_INPUT_KEYS, 'WORKTREE_BASE', 'WSL_DISTRO_NAME'] as const;

/**
 * Save the path environment variables before each test and restore them after it,
 * deleting any that were unset. Call at the top of a describe block.
 */
export function usePathEnvSnapshot(): void {
  const snapshot: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of PATH_ENV_VARS) {
      snapshot[key] = process.env[key];
    }
  });

  afterEach(() => {
    for (const key of PATH_ENV_VARS) {
      if (snapshot[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = snapshot[key];
      }
    }
  });
}

/**
 * Lets this test file reach the network, and its children too, which inherit the setting:
 * the test network guard (`network-guard.ts`) stays off from its `beforeAll` to its
 * `afterAll`. Call it at the top of a file whose tests need a real remote host, so the
 * permission is visible there.
 */
export function allowNetwork(): void {
  let previous: string | undefined;
  beforeAll(() => {
    previous = process.env[NETWORK_GUARD_ENV];
    process.env[NETWORK_GUARD_ENV] = 'allowed';
  });
  afterAll(() => {
    process.env[NETWORK_GUARD_ENV] = previous;
  });
}

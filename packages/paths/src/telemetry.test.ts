import { describe, test, expect, beforeEach, afterEach, spyOn, jest } from 'bun:test';
import { tmpdir } from 'os';
import { setImmediate } from 'node:timers/promises';
import { join } from 'path';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';

import {
  captureWorkflowInvoked,
  captureArchonStarted,
  captureArchonActive,
  captureChatTurn,
  capturePluginInstalled,
  captureWorkflowNoMatch,
  captureCodebaseRegistered,
  captureWorkflowTerminal,
  resetTelemetryForTests,
} from './telemetry';
import { removeTempTree } from './test-utils';
import { claimDailyStart, NOTICE_STAMP_FILENAME } from './telemetry-consent';
import { runRefForTelemetry, TELEMETRY_SCHEMA_VERSION } from './telemetry-events';
import { shutdownTelemetry } from './telemetry-transport';

const ENV_VARS = [
  'ARCHON_HOME',
  'ARCHON_TELEMETRY_DISABLED',
  'DO_NOT_TRACK',
  'CI',
  'POSTHOG_API_KEY',
  'POSTHOG_HOST',
];

function saveEnv(): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_VARS) saved[key] = process.env[key];
  return saved;
}

function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const key of ENV_VARS) {
    if (saved[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = saved[key];
    }
  }
}

const TEST_FLUSH_TIMEOUT_MS = 10000;

describe('first-run notice (via captureWorkflowInvoked)', () => {
  let saved: Record<string, string | undefined>;
  let tmpHome: string;
  let originalIsTTY: boolean | undefined;
  let restoreFetch: () => void;
  const stampPath = (): string => join(tmpHome, NOTICE_STAMP_FILENAME);

  beforeEach(() => {
    saved = saveEnv();
    tmpHome = mkdtempSync(join(tmpdir(), 'archon-telemetry-notice-'));
    process.env.ARCHON_HOME = tmpHome;
    // Telemetry must be enabled for the notice path to be reachable.
    delete process.env.ARCHON_TELEMETRY_DISABLED;
    delete process.env.DO_NOT_TRACK;
    delete process.env.CI;
    delete process.env.POSTHOG_API_KEY;
    originalIsTTY = process.stderr.isTTY;
    const fetchImpl = Object.assign(
      (): Promise<Response> => Promise.resolve(new Response('{"status":"ok"}', { status: 200 })),
      { preconnect: (): void => undefined }
    );
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(fetchImpl);
    restoreFetch = () => fetchSpy.mockRestore();
    resetTelemetryForTests();
  });

  afterEach(async () => {
    try {
      // Discarding the singleton alone leaves its SDK flush timer alive.
      await shutdownTelemetry(TEST_FLUSH_TIMEOUT_MS);
    } finally {
      restoreFetch();
      Object.defineProperty(process.stderr, 'isTTY', { value: originalIsTTY, configurable: true });
      restoreEnv(saved);
      resetTelemetryForTests();
      await removeTempTree(tmpHome);
    }
  });

  function setTTY(value: boolean): void {
    Object.defineProperty(process.stderr, 'isTTY', { value, configurable: true });
  }

  test('does not write the notice when stderr is not a TTY', () => {
    setTTY(false);
    const writeSpy = spyOn(process.stderr, 'write').mockImplementation(() => true);
    captureWorkflowInvoked({ runId: 'run-1', isChild: false, workflowName: 'w' });
    expect(writeSpy).not.toHaveBeenCalled();
    expect(existsSync(stampPath())).toBe(false);
    writeSpy.mockRestore();
  });

  test('writes the notice once on first invocation (TTY, no stamp) and stamps it', () => {
    setTTY(true);
    const writeSpy = spyOn(process.stderr, 'write').mockImplementation(() => true);
    captureWorkflowInvoked({ runId: 'run-1', isChild: false, workflowName: 'w' });
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(String(writeSpy.mock.calls[0]?.[0])).toContain('anonymous usage telemetry');
    expect(existsSync(stampPath())).toBe(true);
    writeSpy.mockRestore();
  });

  test('renews the notice for v8 installs and honors the v9 stamp across processes', async () => {
    writeFileSync(join(tmpHome, 'telemetry-notice-shown-v8'), 'old');
    setTTY(true);
    const writeSpy = spyOn(process.stderr, 'write').mockImplementation(() => true);
    captureWorkflowInvoked({ runId: 'run-1', isChild: false, workflowName: 'w' });
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(String(writeSpy.mock.calls[0]?.[0])).toContain(
      'Archon collects anonymous usage telemetry — now also which plugin you install\n' +
        'with `archon plugin add` or `update`, `archon provider add` or `archon setup`: its\n' +
        'public GitHub id (owner/repo/path) and kind, so the plugin marketplace can count\n' +
        'installs.'
    );
    const notice = String(writeSpy.mock.calls[0]?.[0]).replace(/\s+/g, ' ');
    for (const disclosure of [
      'cache-read and cache-write token counts for direct chat turns, plus whether cache totals are partial (numbers only, never message content)',
      'the shape of each workflow (node-type counts, depth, fan-out, how many commands it uses, a prompt-size bucket)',
      "for a copy of a bundled workflow, which bundled one it came from — never your own workflow's name, description or text",
      'an anonymous per-run reference (a hash, never the run id), cancelled runs',
      'how Archon was installed (binary, Docker, or source), the build commit',
      'chat activity (platform/provider/model, never message content)',
      'aggregate usage totals (token counts, cost, durations, loop iterations)',
      'approval decisions (approved/rejected only), deployment shape, a categorical failure class',
      'workflow name, run outcome, OS/arch, and version',
      "A plugin id starts with its publisher's GitHub name, which is yours if you install a plugin you published",
      'Still no code, prompts, file paths, or IP',
      'see README "Telemetry"',
      'Opt out anytime: DO_NOT_TRACK=1 or ARCHON_TELEMETRY_DISABLED=1',
    ]) {
      expect(notice).toContain(disclosure);
    }
    expect(NOTICE_STAMP_FILENAME).toBe('telemetry-notice-shown-v9');
    expect(existsSync(stampPath())).toBe(true);
    await shutdownTelemetry(TEST_FLUSH_TIMEOUT_MS);
    resetTelemetryForTests();
    captureWorkflowInvoked({ runId: 'run-2', isChild: false, workflowName: 'w' });
    expect(writeSpy).toHaveBeenCalledTimes(1);
    writeSpy.mockRestore();
  });

  test('does not write again in the same process (noticeChecked guard)', () => {
    setTTY(true);
    const writeSpy = spyOn(process.stderr, 'write').mockImplementation(() => true);
    captureWorkflowInvoked({ runId: 'run-1', isChild: false, workflowName: 'w' });
    // Without the stamp (as when writing it fails), only the in-process guard stops a repeat.
    rmSync(stampPath());
    captureWorkflowInvoked({ runId: 'run-1', isChild: false, workflowName: 'w2' });
    expect(writeSpy).toHaveBeenCalledTimes(1);
    writeSpy.mockRestore();
  });

  test('skips the notice when the stamp file already exists (cross-run idempotency)', () => {
    mkdirSync(tmpHome, { recursive: true });
    writeFileSync(stampPath(), '2026-01-01T00:00:00.000Z', 'utf8');
    setTTY(true);
    const writeSpy = spyOn(process.stderr, 'write').mockImplementation(() => true);
    captureWorkflowInvoked({ runId: 'run-1', isChild: false, workflowName: 'w' });
    expect(writeSpy).not.toHaveBeenCalled();
    writeSpy.mockRestore();
  });

  test('does not write the notice when telemetry is disabled', () => {
    setTTY(true);
    process.env.DO_NOT_TRACK = '1';
    resetTelemetryForTests();
    const writeSpy = spyOn(process.stderr, 'write').mockImplementation(() => true);
    captureWorkflowInvoked({ runId: 'run-1', isChild: false, workflowName: 'w' });
    expect(writeSpy).not.toHaveBeenCalled();
    expect(existsSync(stampPath())).toBe(false);
    writeSpy.mockRestore();
  });
});

describe('shutdownTelemetry when disabled', () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = saveEnv();
    resetTelemetryForTests();
    process.env.ARCHON_TELEMETRY_DISABLED = '1';
  });

  afterEach(() => {
    restoreEnv(saved);
    resetTelemetryForTests();
  });

  test('shutdownTelemetry is a no-op when never initialized', async () => {
    await expect(shutdownTelemetry()).resolves.toBeUndefined();
  });
});

interface WireEvent {
  event: string;
  properties: Record<string, unknown>;
}

async function captureTelemetry(capture: () => void, urls: string[] = []): Promise<WireEvent[]> {
  delete process.env.ARCHON_TELEMETRY_DISABLED;
  delete process.env.DO_NOT_TRACK;
  delete process.env.CI;
  delete process.env.POSTHOG_API_KEY;
  const bodies: (string | Blob)[] = [];
  const fetchImpl = Object.assign(
    (url: Parameters<typeof fetch>[0], options?: Parameters<typeof fetch>[1]) => {
      options?.signal?.throwIfAborted();
      const body = options?.body;
      if (String(url).endsWith('/batch/') && (typeof body === 'string' || body instanceof Blob)) {
        bodies.push(body);
        urls.push(String(url));
      }
      return Promise.resolve(new Response('{"status":"ok"}', { status: 200 }));
    },
    { preconnect: (): void => undefined }
  );
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(fetchImpl);
  try {
    try {
      capture();
    } finally {
      // Wire assertions need delivery even when CPU contention exceeds the exit budget.
      await shutdownTelemetry(TEST_FLUSH_TIMEOUT_MS);
    }
    const events: WireEvent[] = [];
    for (const body of bodies) {
      const text =
        typeof body === 'string'
          ? body
          : new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await body.arrayBuffer())));
      events.push(...(JSON.parse(text) as { batch: WireEvent[] }).batch);
    }
    return events;
  } finally {
    fetchSpy.mockRestore();
  }
}

function eventProperties(
  events: WireEvent[],
  name: string,
  workflowName?: string
): Record<string, unknown> {
  const event = events.find(
    event =>
      event.event === name &&
      (workflowName === undefined || event.properties.workflow_name === workflowName)
  );
  if (!event)
    throw new Error(`Missing telemetry event: ${name} (${workflowName ?? 'any workflow'})`);
  return event.properties;
}

describe('new capture functions are fire-and-forget no-throw', () => {
  let saved: Record<string, string | undefined>;
  let tmpHome: string;

  beforeEach(() => {
    saved = saveEnv();
    tmpHome = mkdtempSync(join(tmpdir(), 'archon-telemetry-capture-'));
    process.env.ARCHON_HOME = tmpHome;
    resetTelemetryForTests();
  });

  afterEach(async () => {
    restoreEnv(saved);
    resetTelemetryForTests();
    await removeTempTree(tmpHome);
  });

  test('wire capture survives compression completing after the production exit deadline', async () => {
    const compressed = Promise.withResolvers<void>();
    const releaseCompression = Promise.withResolvers<void>();
    const originalBlob = Response.prototype.blob;
    const blobSpy = spyOn(Response.prototype, 'blob').mockImplementation(async function (
      this: Response
    ) {
      const body = await originalBlob.call(this);
      compressed.resolve();
      await releaseCompression.promise;
      return body;
    });
    jest.useFakeTimers();
    try {
      const captured = captureTelemetry(() => captureArchonStarted({ surface: 'cli' }));
      await compressed.promise;
      // Hold the real gzip result past 75 ms, then drain deadline reactions before delivery.
      jest.advanceTimersByTime(76);
      await setImmediate();
      releaseCompression.resolve();
      const events = await captured;
      expect(eventProperties(events, 'archon_started')).toMatchObject({
        schema_version: TELEMETRY_SCHEMA_VERSION,
        surface: 'cli',
        $ip: '',
        $process_person_profile: false,
      });
    } finally {
      releaseCompression.resolve();
      jest.useRealTimers();
      blobSpy.mockRestore();
    }
  });

  test('exit flush returns at the 75 ms deadline against stalled ingestion and aborts its fetch', async () => {
    delete process.env.ARCHON_TELEMETRY_DISABLED;
    delete process.env.DO_NOT_TRACK;
    delete process.env.CI;
    delete process.env.POSTHOG_API_KEY;
    const sent = Promise.withResolvers<AbortSignal | undefined>();
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(
        (_url: Parameters<typeof fetch>[0], options?: Parameters<typeof fetch>[1]) => {
          sent.resolve(options?.signal ?? undefined);
          return Promise.withResolvers<Response>().promise;
        },
        { preconnect: (): void => undefined }
      )
    );
    jest.useFakeTimers();
    try {
      captureArchonStarted({ surface: 'cli' });
      let returned = false;
      void shutdownTelemetry().then(() => {
        returned = true;
      });
      // The SDK arms its deadline before it sends, so the clock starts before this fetch.
      const signal = await sent.promise;
      jest.advanceTimersByTime(74);
      await setImmediate();
      expect(returned).toBe(false);
      jest.advanceTimersByTime(1);
      await setImmediate();
      expect(returned).toBe(true);
      expect(signal?.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
      fetchSpy.mockRestore();
    }
  });

  test('archon_started is sent once per surface per UTC day', async () => {
    const events = await captureTelemetry(() => {
      captureArchonStarted({ surface: 'cli' });
      captureArchonStarted({ surface: 'cli' });
      captureArchonStarted({ surface: 'server' });
    });
    const started = events.filter(event => event.event === 'archon_started');
    expect(started.map(event => event.properties.surface)).toEqual(['cli', 'server']);
    expect(claimDailyStart('cli')).toBe(false);
    expect(claimDailyStart('cli', new Date(Date.now() + 24 * 60 * 60 * 1000))).toBe(true);
  });

  test('the first event goes to the POSTHOG_HOST set at capture, even when it changes right after', async () => {
    const urls: string[] = [];
    const events = await captureTelemetry(() => {
      process.env.POSTHOG_HOST = 'https://operator.example';
      captureArchonStarted({ surface: 'cli' });
      // `doctor --cwd` drops it here when the named directory's `.env` holds the same value.
      delete process.env.POSTHOG_HOST;
    }, urls);
    expect(events.map(({ event }) => event)).toEqual(['archon_started']);
    expect(urls).toEqual(['https://operator.example/batch/']);
  });

  test('captureArchonActive does not throw (enabled)', async () => {
    await captureTelemetry(() => {
      expect(() => captureArchonActive({ surface: 'server' })).not.toThrow();
    });
  });

  test('no-match decisions have a separate anonymous event from ordinary chat', async () => {
    const events = await captureTelemetry(() => {
      captureChatTurn({ outcome: 'completed' });
      captureWorkflowNoMatch('cli');
    });
    expect(eventProperties(events, 'chat_turn_handled')).toMatchObject({ outcome: 'completed' });
    expect(eventProperties(events, 'workflow_no_match')).toMatchObject({
      $process_person_profile: false,
      $ip: '',
      schema_version: TELEMETRY_SCHEMA_VERSION,
      transport: 'cli',
    });
  });

  test('installing a plugin reports its public id, kind and action, and nothing else', async () => {
    const events = await captureTelemetry(() => {
      capturePluginInstalled({
        pluginId: 'acme/tools/packs/review',
        kind: 'workflow-pack',
        action: 'add',
      });
      // Not a plugin id: nothing is sent, so free text can never ride this event.
      capturePluginInstalled({ pluginId: '/Users/me/secret plugin', kind: 'forge', action: 'add' });
      capturePluginInstalled({ pluginId: 'acme/tools/../../me', kind: 'forge', action: 'add' });
    });
    const installed = events.filter(event => event.event === 'plugin_installed');
    expect(installed).toHaveLength(1);
    const {
      os,
      arch,
      archon_version,
      is_binary,
      install_channel,
      git_commit,
      runtime_version,
      is_ci,
      is_tty,
      ...own
    } = installed[0]?.properties ?? {};
    expect(
      Object.keys(own)
        .filter(key => !key.startsWith('$'))
        .sort()
    ).toEqual(['action', 'plugin_id', 'plugin_kind', 'schema_version']);
    expect(own).toMatchObject({
      $process_person_profile: false,
      $ip: '',
      plugin_id: 'acme/tools/packs/review',
      plugin_kind: 'workflow-pack',
      action: 'add',
    });
  });

  test('no-match reporting respects telemetry opt-out', async () => {
    const events = await captureTelemetry(() => {
      process.env.DO_NOT_TRACK = '1';
      captureWorkflowNoMatch('cli');
    });
    expect(events).toEqual([]);
  });

  test('captureCodebaseRegistered does not throw (enabled)', async () => {
    await captureTelemetry(() => {
      expect(() => captureCodebaseRegistered()).not.toThrow();
    });
  });

  test('captureArchonStarted serializes deployment shape to wire properties (enabled)', async () => {
    const events = await captureTelemetry(() => {
      captureArchonStarted({
        surface: 'server',
        store: 'postgresql',
        dbKind: 'postgresql',
        webAuthEnabled: true,
        githubAuthMode: 'app',
        chatPluginIds: ['slack', 'community-chat'],
        // multiUser intentionally omitted —
        // absent fields must be omitted from the wire, not sent as undefined.
      });
    });
    const props = eventProperties(events, 'archon_started');
    expect(props.surface).toBe('server');
    expect(props.store).toBe('postgresql');
    expect(props.db_kind).toBe('postgresql');
    expect(props.web_auth_enabled).toBe(true);
    expect(props.github_auth_mode).toBe('app');
    expect(props.adapter_slack).toBe(true);
    expect(props.chat_plugins).toBe(2);
    expect(JSON.stringify(props)).not.toContain('community-chat');
    // Omitted fields must not appear on the wire at all
    expect('multi_user' in props).toBe(false);
    // Privacy invariants ride on every event
    expect(props.$process_person_profile).toBe(false);
    expect(props.$ip).toBe('');
  });

  test('captureChatTurn serializes usage and cache fields to snake_case wire keys (enabled)', async () => {
    const events = await captureTelemetry(() => {
      captureChatTurn({
        platform: 'web',
        provider: 'claude',
        model: 'sonnet',
        outcome: 'completed',
        durationMs: 5120,
        costUsd: 0.03,
        tokensIn: 900,
        tokensOut: 210,
        cacheReadTokens: 700,
        cacheWriteTokens: 0,
        cachePartialTokens: true,
      });
    });
    const props = eventProperties(events, 'chat_turn_handled');
    expect(props).toMatchObject({
      cache_read_tokens: 700,
      cache_write_tokens: 0,
      cache_partial: true,
      schema_version: TELEMETRY_SCHEMA_VERSION,
    });
    expect(props.model).toBe('sonnet');
    expect(props.duration_ms).toBe(5120);
    expect(props.cost_usd).toBe(0.03);
    expect(props.tokens_in).toBe(900);
    expect(props.tokens_out).toBe(210);
    expect(props.$process_person_profile).toBe(false);
    expect(props.$ip).toBe('');
  });

  test('captureWorkflowTerminal serializes run identity, outcome events, cache totals and machine context', async () => {
    const events = await captureTelemetry(() => {
      captureWorkflowTerminal({
        outcome: 'completed',
        runId: 'run-db-id-1',
        isChild: false,
        workflowName: 'implement',
        workflowSource: 'bundled',
        tokensIn: 100,
        tokensOut: 10,
        cacheReadTokens: 70,
        cacheWriteTokens: 0,
      });
      captureWorkflowTerminal({
        outcome: 'completed',
        workflowName: 'plan',
        workflowSource: 'bundled',
        tokensIn: 100,
        tokensOut: 10,
        cacheReadTokens: 70,
        cacheWriteTokens: 0,
        cachePartialTokens: true,
      });
      captureWorkflowTerminal({
        outcome: 'cancelled',
        runId: 'run-db-id-2',
        workflowName: 'deploy-acme-prod',
        workflowSource: 'project',
        cancelReason: 'operator',
      });
    });
    const exact = eventProperties(events, 'workflow_completed', 'implement');
    expect(exact).toMatchObject({
      schema_version: TELEMETRY_SCHEMA_VERSION,
      run_ref: runRefForTelemetry('run-db-id-1'),
      is_child: false,
      // Super-properties: this test runs from a source checkout.
      install_channel: 'source',
      git_commit: expect.stringMatching(/^[0-9a-f]{7}$/),
      tokens_in: 100,
      tokens_out: 10,
      cache_read_tokens: 70,
      cache_write_tokens: 0,
    });
    // A complete total carries no flag, so absence keeps its meaning.
    expect(exact).not.toHaveProperty('cache_partial');

    // Identical totals, but only a floor. Without the flag these two would pool together
    // and bias aggregate cache figures low across installs (#2662).
    const floor = eventProperties(events, 'workflow_completed', 'plan');
    expect(floor).toMatchObject({
      schema_version: TELEMETRY_SCHEMA_VERSION,
      cache_read_tokens: 70,
      cache_write_tokens: 0,
      cache_partial: true,
    });
    // The event name carries the outcome, so neither it nor is_builtin is repeated.
    expect(exact).not.toHaveProperty('outcome');
    expect(exact).not.toHaveProperty('is_builtin');
    const cancelled = eventProperties(events, 'workflow_cancelled');
    expect(cancelled).toMatchObject({ workflow_name: 'custom', cancel_reason: 'operator' });
    // Only the hashed reference leaves the machine, never the run's database id.
    expect(JSON.stringify(events)).not.toContain('run-db-id');
  });
  test('captureWorkflowInvoked serializes workflow shape and bundled ancestry', async () => {
    const events = await captureTelemetry(() => {
      captureWorkflowInvoked({
        runId: 'run-shape',
        isChild: false,
        workflowName: 'acme-intake',
        workflowSource: 'project',
        shape: {
          nodeCounts: { prompt: 3, bash: 1, loop: 0 },
          graphDepth: 4,
          maxFanOut: 2,
          commandRefs: 1,
          promptCharsBucket: '1k_5k',
        },
        ancestry: { derivedFrom: 'archon-implement', derivedSimilarity: 'modified' },
      });
    });
    const invoked = eventProperties(events, 'workflow_invoked');
    expect(invoked).toMatchObject({
      schema_version: TELEMETRY_SCHEMA_VERSION,
      workflow_name: 'custom',
      nodes_prompt: 3,
      nodes_bash: 1,
      graph_depth: 4,
      max_fan_out: 2,
      command_refs: 1,
      prompt_chars_bucket: '1k_5k',
      derived_from: 'archon-implement',
      derived_similarity: 'modified',
    });
    // A node type with no nodes is left out rather than sent as zero.
    expect(invoked).not.toHaveProperty('nodes_loop');
    expect(JSON.stringify(events)).not.toContain('acme-intake');
  });
});

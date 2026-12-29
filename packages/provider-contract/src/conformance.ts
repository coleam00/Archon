import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { awaitingTurnSettlement } from './settled';
import { providerChunkSchema, subtaskTerminalStatusSchema, type ProviderChunk } from './events';
import type { ProviderCapabilities } from './capabilities';
import { credentialStatusSchema, type CredentialStatus } from './credential-status';
import { providerFailureSchema, type ProviderFailureClass } from './failure';

/**
 * Checks any provider, built in or a plugin, against the contract. The provider owns its
 * fixtures (how to drive its SDK into each state); these checks read only what it emitted.
 * Each check returns one line per violation, so an empty list means the provider conforms.
 */

/** One way to make the provider fail, the class it must report, and the vendor text it must keep. */
export interface ProviderFailureCase {
  name: string;
  expected: ProviderFailureClass;
  /** Vendor text the failure's `evidence` must contain: the class never replaces the evidence. */
  evidence: string;
  /** Runs one provider turn and yields its stream chunks. */
  run: () => AsyncIterable<unknown>;
}

function isResultChunk(
  chunk: unknown
): chunk is { type: 'result'; failure?: unknown; isError?: unknown } {
  return (
    typeof chunk === 'object' && chunk !== null && (chunk as { type?: unknown }).type === 'result'
  );
}

/**
 * A failed turn ends in exactly one result whose `failure` parses, carries the expected
 * class and keeps the vendor's evidence, and which still sets `isError` for readers that
 * do not read `failure` yet.
 */
export async function checkFailureClasses(
  cases: readonly ProviderFailureCase[]
): Promise<string[]> {
  const violations: string[] = [];
  for (const failureCase of cases) {
    const results: { failure?: unknown; isError?: unknown }[] = [];
    try {
      for await (const chunk of failureCase.run()) {
        if (isResultChunk(chunk)) results.push(chunk);
      }
    } catch (error) {
      violations.push(
        `${failureCase.name}: threw instead of reporting a typed failure (${(error as Error).message})`
      );
      continue;
    }
    violations.push(...checkFailureResult(failureCase, results));
  }
  return violations;
}

function checkFailureResult(
  failureCase: ProviderFailureCase,
  results: { failure?: unknown; isError?: unknown }[]
): string[] {
  const violations: string[] = [];
  if (results.length !== 1) {
    violations.push(`${failureCase.name}: expected one result, got ${String(results.length)}`);
    return violations;
  }
  const { failure, isError } = results[0];
  if (failure === undefined) {
    violations.push(`${failureCase.name}: result carries no failure`);
    return violations;
  }
  const parsed = providerFailureSchema.safeParse(failure);
  if (!parsed.success) {
    violations.push(`${failureCase.name}: failure is malformed (${parsed.error.message})`);
    return violations;
  }
  if (parsed.data.class !== failureCase.expected) {
    violations.push(
      `${failureCase.name}: reported ${parsed.data.class}, expected ${failureCase.expected}`
    );
  }
  if (!parsed.data.evidence.includes(failureCase.evidence)) {
    violations.push(
      `${failureCase.name}: evidence does not keep the vendor text "${failureCase.evidence}"`
    );
  }
  if (isError !== true) {
    violations.push(`${failureCase.name}: a failed result does not set isError`);
  }
  return violations;
}

/** One provider turn, for checks that hold for every turn whether it succeeds or fails. */
export interface ProviderTurnCase {
  name: string;
  /** Runs one provider turn and yields its stream chunks. */
  run: () => AsyncIterable<unknown>;
}

function chunkType(chunk: unknown): unknown {
  return typeof chunk === 'object' && chunk !== null
    ? (chunk as { type?: unknown }).type
    : undefined;
}

/**
 * Every turn ends in exactly one `settled`, sent as the last chunk, after the turn's
 * `result`. The engine finishes a node on it, so a provider that never sends it keeps the
 * node open until its stream ends, and one that sends it early ends the node while work
 * still runs.
 */
export async function checkSettled(cases: readonly ProviderTurnCase[]): Promise<string[]> {
  const violations: string[] = [];
  for (const turnCase of cases) {
    const chunks: unknown[] = [];
    try {
      for await (const chunk of turnCase.run()) chunks.push(chunk);
    } catch (error) {
      violations.push(`${turnCase.name}: threw instead of settling (${(error as Error).message})`);
      continue;
    }
    const types = chunks.map(chunkType);
    const settledAt = types.indexOf('settled');
    const settledCount = types.filter(type => type === 'settled').length;
    if (settledCount !== 1) {
      violations.push(`${turnCase.name}: expected one settled, got ${String(settledCount)}`);
      continue;
    }
    if (settledAt !== types.length - 1) {
      violations.push(`${turnCase.name}: settled is not the last chunk`);
    }
    if (!hasCurrentResult(chunks.slice(0, settledAt))) {
      violations.push(`${turnCase.name}: settled arrives before the current phase result`);
    }
  }
  return violations;
}

function hasCurrentResult(chunks: readonly unknown[]): boolean {
  return chunks.reduce<boolean>((awaiting, chunk) => {
    const parsed = providerChunkSchema.safeParse(chunk);
    return parsed.success ? awaitingTurnSettlement(awaiting, parsed.data) : awaiting;
  }, false);
}

/** Runtime evidence is sampled as the provider emits, so invented closes cannot pass. */
export interface ProviderBackgroundCase extends ProviderTurnCase {
  runtimeStatus(taskId: string): Extract<ProviderChunk, { type: 'subtask' }>['status'] | undefined;
}

export async function checkBackgroundSettle(
  cases: readonly ProviderBackgroundCase[]
): Promise<string[]> {
  if (cases.length === 0) return ['reported provider has no background conformance cases'];
  const violations: string[] = [];
  for (const turn of cases) violations.push(...(await checkBackgroundTurn(turn)));
  return violations;
}

async function checkBackgroundTurn(turn: ProviderBackgroundCase): Promise<string[]> {
  const violations: string[] = [];
  const observed = new Set<string>();
  let resultWhileLive = false;
  let settled = false;
  const isLive = (id: string): boolean =>
    !TERMINAL_SUBTASK_STATUSES.has(turn.runtimeStatus(id) ?? '');
  const observe = (chunk: ProviderChunk): void => {
    switch (chunk.type) {
      case 'subtask':
        observed.add(chunk.taskId);
        if (
          TERMINAL_SUBTASK_STATUSES.has(chunk.status) &&
          turn.runtimeStatus(chunk.taskId) !== chunk.status
        ) {
          violations.push(`${turn.name}: invented ${chunk.status} for ${chunk.taskId}`);
        }
        break;
      case 'result':
        resultWhileLive ||= [...observed].some(isLive);
        break;
      case 'settled':
        settled = true;
        for (const id of observed) {
          if (isLive(id)) {
            violations.push(`${turn.name}: runtime still reports ${id} live at settled`);
          }
        }
        break;
    }
  };
  try {
    for await (const raw of turn.run()) {
      const parsed = providerChunkSchema.safeParse(raw);
      if (parsed.success) observe(parsed.data);
    }
  } catch (error) {
    violations.push(
      `${turn.name}: threw before its background work settled (${(error as Error).message})`
    );
    return violations;
  }
  if (!settled || observed.size === 0 || !resultWhileLive) {
    violations.push(`${turn.name}: background case must settle after a result with live work`);
  }
  return violations;
}

const TERMINAL_SUBTASK_STATUSES: ReadonlySet<string> = new Set(subtaskTerminalStatusSchema.options);

/**
 * The stream speaks the contract's vocabulary, and tool calls and subtasks are closed by the
 * provider, never by the engine:
 *  1. every chunk parses with `providerChunkSchema`;
 *  2. every `tool_call` has a unique `toolCallId` and exactly one `tool_call_update` for it,
 *     before the next `result` (an interrupted call closes as `cancelled`). A turn whose
 *     background work outlives its first `result` may start calls after it; those close
 *     before the following `result`;
 *  3. no `tool_call_update` arrives without an earlier `tool_call` for its id;
 *  4. every subtask's last status before `settled` is `completed`, `failed` or `stopped`,
 *     as reported by its runtime (verified by `checkBackgroundSettle`).
 *     A stream that never settles is reported by `checkSettled`;
 *  5. a `session` chunk is optional, but comes at most once and before the first `result`,
 *     and every `result` that names a session names the same one.
 */
export async function checkEventVocabulary(cases: readonly ProviderTurnCase[]): Promise<string[]> {
  const violations: string[] = [];
  for (const turnCase of cases) {
    const chunks: ProviderChunk[] = [];
    try {
      let index = 0;
      for await (const raw of turnCase.run()) {
        const parsed = providerChunkSchema.safeParse(raw);
        if (parsed.success) chunks.push(parsed.data);
        else {
          violations.push(
            `${turnCase.name}: rule 1, chunk ${String(index)} (type ${JSON.stringify(chunkType(raw))}) is not a provider chunk (${parsed.error.message})`
          );
        }
        index++;
      }
    } catch (error) {
      violations.push(`${turnCase.name}: threw (${(error as Error).message})`);
      continue;
    }
    violations.push(
      ...[...toolAndSubtaskClosure(chunks), ...sessionAnnouncement(chunks)].map(
        v => `${turnCase.name}: ${v}`
      )
    );
  }
  return violations;
}

/** Rule 5 over the chunks that parsed. */
function sessionAnnouncement(chunks: readonly ProviderChunk[]): string[] {
  const violations: string[] = [];
  let announced: string | undefined;
  let sawResult = false;
  for (const chunk of chunks) {
    if (chunk.type === 'session') {
      if (announced !== undefined) violations.push('rule 5, session is announced twice');
      else if (sawResult) violations.push('rule 5, session is announced after a result');
      announced = chunk.sessionId;
    } else if (chunk.type === 'result') {
      sawResult = true;
      if (announced !== undefined && chunk.sessionId && chunk.sessionId !== announced) {
        violations.push(
          `rule 5, a result names session ${chunk.sessionId}, not the announced ${announced}`
        );
      }
    }
  }
  return violations;
}

/** Rules 2 to 4 over the chunks that parsed. */
function toolAndSubtaskClosure(chunks: readonly ProviderChunk[]): string[] {
  const violations: string[] = [];
  const startedCalls = new Set<string>();
  const openCalls = new Set<string>();
  /** Calls a refusal closed without a start; that update is their terminal one. */
  const refusedOnlyCalls = new Set<string>();
  /** Calls already reported open at a `result`; their late update is not reported again. */
  const lateCalls = new Set<string>();
  const openSubtasks = new Set<string>();
  for (const chunk of chunks) {
    switch (chunk.type) {
      case 'tool_call':
      case 'tool_call_update':
        observeToolCallClosure(
          chunk,
          startedCalls,
          openCalls,
          refusedOnlyCalls,
          lateCalls,
          violations
        );
        break;
      case 'subtask':
        if (TERMINAL_SUBTASK_STATUSES.has(chunk.status)) openSubtasks.delete(chunk.taskId);
        else openSubtasks.add(chunk.taskId);
        break;
      case 'result':
        for (const toolCallId of openCalls) {
          violations.push(`rule 2, tool call ${toolCallId} is still open at a result`);
          lateCalls.add(toolCallId);
        }
        openCalls.clear();
        break;
      case 'settled':
        for (const taskId of openSubtasks) {
          violations.push(`rule 4, subtask ${taskId} is still open at settled`);
        }
        openSubtasks.clear();
        break;
    }
  }
  for (const toolCallId of openCalls) {
    violations.push(`rule 2, tool call ${toolCallId} is never closed`);
  }
  return violations;
}

function observeToolCallClosure(
  chunk: Extract<ProviderChunk, { type: 'tool_call' | 'tool_call_update' }>,
  startedCalls: Set<string>,
  openCalls: Set<string>,
  refusedOnlyCalls: Set<string>,
  lateCalls: ReadonlySet<string>,
  violations: string[]
): void {
  if (chunk.type === 'tool_call') {
    if (refusedOnlyCalls.has(chunk.toolCallId)) {
      violations.push(
        `rule 2, tool call ${chunk.toolCallId} is started after its refusal closed it`
      );
    } else if (startedCalls.has(chunk.toolCallId)) {
      violations.push(`rule 2, tool call ${chunk.toolCallId} is started twice`);
    } else {
      startedCalls.add(chunk.toolCallId);
      openCalls.add(chunk.toolCallId);
    }
    return;
  }
  if (!startedCalls.has(chunk.toolCallId)) {
    // A refusal is the one update that may close a call the turn never started: a background
    // command the provider declined after the turn's result reports only its refused update,
    // because a start would reopen the result boundary the engine settles on. That one update
    // closes the call, so a second update or a later start for it is a violation. Every other
    // unmatched update is still a violation.
    if (refusedOnlyCalls.has(chunk.toolCallId)) {
      violations.push(`rule 2, tool call ${chunk.toolCallId} is closed twice`);
    } else if (chunk.refused === true) {
      refusedOnlyCalls.add(chunk.toolCallId);
    } else {
      violations.push(`rule 3, tool call ${chunk.toolCallId} is updated before it starts`);
    }
  } else if (!openCalls.delete(chunk.toolCallId) && !lateCalls.has(chunk.toolCallId)) {
    violations.push(`rule 2, tool call ${chunk.toolCallId} is closed twice`);
  }
}

/**
 * Every result of a non-failing turn names the session the turn ran in. The engine records
 * it on the node record, which is how a user finds the session to resume it outside Archon.
 * Only a provider that declares `sessionResume` is held to this: one that cannot resume has
 * no session to name.
 */
export async function checkSessionIdReported(
  cases: readonly ProviderTurnCase[]
): Promise<string[]> {
  const violations: string[] = [];
  for (const turnCase of cases) {
    let results = 0;
    let unnamed = 0;
    try {
      for await (const chunk of turnCase.run()) {
        if (!isResultChunk(chunk)) continue;
        results++;
        const { sessionId } = chunk as { sessionId?: unknown };
        if (typeof sessionId !== 'string' || sessionId === '') unnamed++;
      }
    } catch {
      // checkSettled reports the throw.
      continue;
    }
    if (unnamed > 0) {
      violations.push(
        `${turnCase.name}: ${String(unnamed)} of ${String(results)} results carry no sessionId`
      );
    }
  }
  return violations;
}

/** A turn that continues the session `source` in a fork. */
export interface ProviderForkCase extends ProviderTurnCase {
  /** The session the turn forks; it must already exist for the provider to fork. */
  source: string;
}

/**
 * A fork continues its source in a new session and leaves the source unchanged, so two runs
 * that continue one session never write into it together. Every result of the fork turn
 * reports the source's context restored (`resumed: true`) and names a session other than
 * the source: the engine fails a named resume that gets either one wrong. A `session` chunk,
 * when sent, names the fork too: a reader may store it before any result arrives.
 */
export async function checkForkedSession(forkTurn: ProviderForkCase): Promise<string[]> {
  const violations: string[] = [];
  try {
    for await (const chunk of forkTurn.run()) {
      if (
        chunkType(chunk) === 'session' &&
        (chunk as { sessionId?: unknown }).sessionId === forkTurn.source
      ) {
        violations.push(`${forkTurn.name}: the session chunk names the source session, not a fork`);
      }
      if (!isResultChunk(chunk)) continue;
      const { sessionId, resumed } = chunk as { sessionId?: unknown; resumed?: unknown };
      if (resumed !== true) {
        violations.push(`${forkTurn.name}: a result does not report the source session restored`);
      }
      if (sessionId === forkTurn.source) {
        violations.push(`${forkTurn.name}: a result names the source session, not a fork`);
      }
    }
  } catch {
    // checkSettled reports the throw.
  }
  return violations;
}

/**
 * The `toolTurn` fixture must exercise what rule 2 is about: at least two tool calls, one of
 * them interrupted and closed as `cancelled`. A smaller fixture would pass rule 2 vacuously.
 */
async function checkToolTurnShape(toolTurn: ProviderTurnCase): Promise<string[]> {
  let calls = 0;
  let cancelled = 0;
  try {
    for await (const raw of toolTurn.run()) {
      const parsed = providerChunkSchema.safeParse(raw);
      if (!parsed.success) continue;
      if (parsed.data.type === 'tool_call') calls++;
      if (parsed.data.type === 'tool_call_update' && parsed.data.status === 'cancelled') {
        cancelled++;
      }
    }
  } catch {
    // checkEventVocabulary reports the throw.
    return [];
  }
  return calls >= 2 && cancelled >= 1
    ? []
    : [
        `${toolTurn.name}: the tool turn needs two tool calls and one cancelled, got ${String(calls)} and ${String(cancelled)}`,
      ];
}

/** One credential setup, the state its check must report, and the secret it must never echo. */
export interface CredentialStatusCase {
  name: string;
  expected: CredentialStatus['state'];
  /** A credential value planted in the setup. The status must not contain it anywhere. */
  secret: string;
  /** Runs the check against the case's setup. */
  check: () => Promise<unknown>;
}

/**
 * A credential check reports a status that parses, carries the expected state, and never
 * contains the credential it checked: a status reaches logs, run messages and `archon doctor`.
 */
export async function checkCredentialStatuses(
  cases: readonly CredentialStatusCase[]
): Promise<string[]> {
  const violations: string[] = [];
  for (const statusCase of cases) {
    let status: unknown;
    try {
      status = await statusCase.check();
    } catch (error) {
      violations.push(
        `${statusCase.name}: threw instead of reporting a status (${(error as Error).message})`
      );
      continue;
    }
    const parsed = credentialStatusSchema.safeParse(status);
    if (!parsed.success) {
      violations.push(`${statusCase.name}: status is malformed (${parsed.error.message})`);
      continue;
    }
    if (parsed.data.state !== statusCase.expected) {
      violations.push(
        `${statusCase.name}: reported ${parsed.data.state}, expected ${statusCase.expected}`
      );
    }
    // The raw value, not the parsed one: parsing strips unknown keys a secret could hide in.
    if (JSON.stringify(status).includes(statusCase.secret)) {
      violations.push(`${statusCase.name}: status contains the credential value`);
    }
  }
  return violations;
}

/**
 * Exercises MCP config variable expansion for a provider that declares `mcp`.
 * Given a temporary MCP config path, its directory, and the request's project
 * variables, runs a turn and returns the expanded server env/headers delivered
 * to the provider's runtime plus every chunk streamed by the turn.
 */
export interface ProviderMcpEnvCase {
  name: string;
  run: (input: { mcpPath: string; cwd: string; env: Record<string, string> }) => Promise<{
    servers: Record<
      string,
      { env?: Record<string, string>; headers?: Record<string, string> } | undefined
    >;
    chunks: readonly unknown[];
  }>;
}

const MCP_ENV_CONFORMANCE_VARS = {
  projectOnly: 'ARCHON_MCP_CONF_PROJECT_ONLY',
  shared: 'ARCHON_MCP_CONF_SHARED',
  hostOnly: 'ARCHON_MCP_CONF_HOST_ONLY',
  missing: 'ARCHON_MCP_CONF_MISSING',
  otherProject: 'ARCHON_MCP_CONF_OTHER_PROJECT',
} as const;

const MCP_ENV_CONFORMANCE_VALUES = {
  projectOnly: 'project-only-secret-value',
  projectShared: 'project-override-secret-value',
  hostShared: 'host-shared-secret-value',
  hostOnly: 'host-only-secret-value',
} as const;

function checkMcpExpandedValues(
  caseName: string,
  servers: Record<
    string,
    { env?: Record<string, string>; headers?: Record<string, string> } | undefined
  >
): string[] {
  const stdioEnv = servers.stdio?.env;
  const httpHeaders = servers.http?.headers;
  const expectedAuth = `Bearer ${MCP_ENV_CONFORMANCE_VALUES.projectOnly}`;
  const assertions: [string | undefined, string, string][] = [
    [
      stdioEnv?.PROJECT_ONLY,
      MCP_ENV_CONFORMANCE_VALUES.projectOnly,
      'project-only variable did not expand to its project value',
    ],
    [
      stdioEnv?.OVERRIDE,
      MCP_ENV_CONFORMANCE_VALUES.projectShared,
      'project variable did not override Archon environment',
    ],
    [
      stdioEnv?.HOST_ONLY,
      MCP_ENV_CONFORMANCE_VALUES.hostOnly,
      'host environment variable did not expand',
    ],
    [stdioEnv?.MISSING, '', 'undefined variable did not expand to empty string'],
    [stdioEnv?.OTHER_PROJECT, '', "another project's variable did not stay empty"],
    [httpHeaders?.Authorization, expectedAuth, 'project-only variable in header did not expand'],
    [
      httpHeaders?.['X-Override'],
      MCP_ENV_CONFORMANCE_VALUES.projectShared,
      'project variable in header did not override Archon environment',
    ],
  ];
  return assertions
    .filter(([actual, expected]) => actual !== expected)
    .map(([actual, _expected, reason]) => `${caseName}: ${reason} (got ${JSON.stringify(actual)})`);
}

function checkMcpWarningsAndSecrets(caseName: string, chunks: readonly unknown[]): string[] {
  const violations: string[] = [];
  const warningMessages = chunks
    .filter(
      (chunk): chunk is { type: 'warning'; message: string } =>
        typeof chunk === 'object' &&
        chunk !== null &&
        (chunk as { type?: unknown }).type === 'warning' &&
        typeof (chunk as { message?: unknown }).message === 'string'
    )
    .map(chunk => chunk.message)
    .join('\n');

  for (const expectedMissing of [
    MCP_ENV_CONFORMANCE_VARS.missing,
    MCP_ENV_CONFORMANCE_VARS.otherProject,
  ]) {
    if (!warningMessages.includes(expectedMissing)) {
      violations.push(`${caseName}: missing variable ${expectedMissing} did not emit a warning`);
    }
  }
  for (const definedVar of [
    MCP_ENV_CONFORMANCE_VARS.projectOnly,
    MCP_ENV_CONFORMANCE_VARS.shared,
    MCP_ENV_CONFORMANCE_VARS.hostOnly,
  ]) {
    if (warningMessages.includes(definedVar)) {
      violations.push(`${caseName}: defined variable ${definedVar} was warned as missing`);
    }
  }

  const serializedChunks = JSON.stringify(chunks);
  if (Object.values(MCP_ENV_CONFORMANCE_VALUES).some(secret => serializedChunks.includes(secret))) {
    violations.push(`${caseName}: streamed output contains an expanded secret value`);
  }
  return violations;
}

/**
 * Every provider that supports `mcp:` expands MCP config variables using the same
 * precedence rule: project variables override Archon's environment, Archon's
 * environment fills in the rest, undefined and other-project variables become empty
 * strings with a warning, and no secret value ever appears in streamed output.
 */
export async function checkMcpConfigEnv(mcpCase: ProviderMcpEnvCase): Promise<string[]> {
  const tempDir = await mkdtemp(join(tmpdir(), 'archon-mcp-conformance-'));
  const mcpPath = 'mcp.json';
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.values(MCP_ENV_CONFORMANCE_VARS)) {
    saved[key] = process.env[key];
  }
  try {
    delete process.env[MCP_ENV_CONFORMANCE_VARS.projectOnly];
    delete process.env[MCP_ENV_CONFORMANCE_VARS.missing];
    delete process.env[MCP_ENV_CONFORMANCE_VARS.otherProject];
    process.env[MCP_ENV_CONFORMANCE_VARS.shared] = MCP_ENV_CONFORMANCE_VALUES.hostShared;
    process.env[MCP_ENV_CONFORMANCE_VARS.hostOnly] = MCP_ENV_CONFORMANCE_VALUES.hostOnly;

    const config = {
      stdio: {
        command: 'node',
        args: ['server.js'],
        env: {
          PROJECT_ONLY: `$${MCP_ENV_CONFORMANCE_VARS.projectOnly}`,
          OVERRIDE: `$${MCP_ENV_CONFORMANCE_VARS.shared}`,
          HOST_ONLY: `$${MCP_ENV_CONFORMANCE_VARS.hostOnly}`,
          MISSING: `$${MCP_ENV_CONFORMANCE_VARS.missing}`,
          OTHER_PROJECT: `$${MCP_ENV_CONFORMANCE_VARS.otherProject}`,
        },
      },
      http: {
        type: 'http',
        url: 'https://example.test/mcp',
        headers: {
          Authorization: `Bearer \${${MCP_ENV_CONFORMANCE_VARS.projectOnly}}`,
          'X-Override': `$${MCP_ENV_CONFORMANCE_VARS.shared}`,
        },
      },
    };
    await writeFile(join(tempDir, mcpPath), JSON.stringify(config));

    const result = await mcpCase.run({
      mcpPath,
      cwd: tempDir,
      env: {
        [MCP_ENV_CONFORMANCE_VARS.projectOnly]: MCP_ENV_CONFORMANCE_VALUES.projectOnly,
        [MCP_ENV_CONFORMANCE_VARS.shared]: MCP_ENV_CONFORMANCE_VALUES.projectShared,
      },
    });
    return [
      ...checkMcpExpandedValues(mcpCase.name, result.servers),
      ...checkMcpWarningsAndSecrets(mcpCase.name, result.chunks),
    ];
  } catch (error) {
    return [`${mcpCase.name}: threw during MCP env check (${(error as Error).message})`];
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
}

/** Everything a provider supplies to be checked. Later checks add their own fixtures here. */
export interface ProviderConformanceSuite {
  /** The provider's declared capabilities; pass `getCapabilities()`. */
  capabilities: Pick<ProviderCapabilities, 'sessionResume' | 'sessionFork' | 'backgroundWork'> & {
    mcp?: boolean;
  };
  backgroundCases?: readonly ProviderBackgroundCase[];
  failureCases: readonly ProviderFailureCase[];
  /** Turns that succeed, including one whose result arrives before its work drains. */
  turns: readonly ProviderTurnCase[];
  /**
   * A turn with two tool calls, one of them interrupted. A provider without tools omits it.
   */
  toolTurn?: ProviderTurnCase;
  /** A turn that forks an existing session. Required when the provider declares `sessionFork`. */
  forkTurn?: ProviderForkCase;
  /** Exercises MCP config variable expansion. Required when the provider declares `mcp`. */
  mcpEnvCase?: ProviderMcpEnvCase;
}

export async function runProviderConformance(suite: ProviderConformanceSuite): Promise<string[]> {
  const turns = [
    ...suite.turns,
    ...(suite.toolTurn ? [suite.toolTurn] : []),
    ...(suite.forkTurn ? [suite.forkTurn] : []),
    ...(suite.backgroundCases ?? []),
  ];
  const forkViolations = !suite.capabilities.sessionFork
    ? []
    : suite.forkTurn
      ? await checkForkedSession(suite.forkTurn)
      : ['the provider declares sessionFork but the suite has no forkTurn'];
  const mcpViolations = suite.mcpEnvCase ? await checkMcpConfigEnv(suite.mcpEnvCase) : [];
  return [
    ...(suite.capabilities.backgroundWork === 'reported'
      ? await checkBackgroundSettle(suite.backgroundCases ?? [])
      : []),
    ...(await checkFailureClasses(suite.failureCases)),
    // A failed turn settles too.
    ...(await checkSettled([...turns, ...suite.failureCases])),
    // Every fixture streams the vocabulary, a failed turn included.
    ...(await checkEventVocabulary([...turns, ...suite.failureCases])),
    ...(suite.toolTurn ? await checkToolTurnShape(suite.toolTurn) : []),
    ...(suite.capabilities.sessionResume ? await checkSessionIdReported(turns) : []),
    ...forkViolations,
    ...mcpViolations,
  ];
}

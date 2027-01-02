import {
  ConfigParseError,
  InvalidConfigError,
  readForgeBlock,
} from '@archon/core/config/config-file';
import { EnvSettingError } from '@archon/paths/env-setting-error';
import { carriesRunGitHubIdentity } from '@archon/paths/github-token-env';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { discoverPlugins, type PluginDiscovery, type SourcePlugin } from '@archon/forge/discovery';
import {
  ForgeConfigError,
  type HostForgeDiscovery,
  hostForgeDiscovery,
} from '@archon/forge/host-plugins';
import { checkForgeAccess, dispatchForge, type ForgeOperationAudit } from '@archon/forge/dispatch';
import {
  forgeRequestSchema,
  isMutationRequest,
  mutationTarget,
  mutationAttempt,
  type ForgeRequest,
  type ForgeResponse,
} from '@archon/forge/operations';
import {
  cliForgeCheckRequestSchema,
  cliForgeMetadataRequestSchema,
  cliForgeResponseSchema,
  type CliForgeItemRecord,
  type CliForgeResponse,
} from '@archon/forge';
import { z } from 'zod';
import { OWN_DOCUMENT_SUBCOMMANDS } from '../accepted-flags';
import { wordRefusal } from '../dispatch-guards';
import { readCallingNode } from '../utils/calling-node';
import { readDataFile, UsageError } from '../utils/data-file';
import { writeJsonLine } from '../utils/stdout';
import type { recordRunChange, recordRunMerge, RunMergeFacts } from './forge-merge-record';
import type { CliCommandHost } from '../utils/command-host';
import { COMMAND_EXITS, type CommandExit, type PlainExit } from '../utils/exit-codes';

/** The operation's audit event on the run, through the store the install selects (database or `store: files`). */
async function persistAudit(audit: ForgeOperationAudit, runId: string): Promise<void> {
  const { createCliCommandHost } = await import('../utils/command-host');
  const { closeDatabase } = await import('@archon/core/db/connection');
  try {
    await (await createCliCommandHost()).writers.persistWorkflowEvent({
      workflow_run_id: runId,
      event_type: 'integration_operation',
      data: { integration: 'forge', ...audit },
    });
  } finally {
    await closeDatabase();
  }
}

/** A notice for the run, as `archon workflow notice` records it: through the store the install selects. */
async function emitRunNotice(
  input: Parameters<CliCommandHost['writers']['emitWorkflowNotice']>[0]
): Promise<void> {
  const { createCliCommandHost } = await import('../utils/command-host');
  const { closeDatabase } = await import('@archon/core/db/connection');
  try {
    await (await createCliCommandHost()).writers.emitWorkflowNotice(input);
  } finally {
    await closeDatabase();
  }
}

/**
 * What the run is told before a node's call sleeps on a forge rate limit: the refused
 * attempt as an audit event, with `limitWait.until`, and a notice, which `workflow status`
 * and the attention stream show. Either failing throws, so the host does not wait. Once both
 * are told, the same line goes to stderr: an agent whose shell tool moved the command to the
 * background reads there that it is a deliberate wait, and until when.
 */
async function announceLimitWait(
  refused: ForgeOperationAudit,
  runId: string,
  context: ForgeCommandContext
): Promise<void> {
  const text = `Waiting on a forge rate limit (${refused.operation}); archon forge sends it again at ${refused.limitWait?.until ?? 'the reset'}.`;
  await (context.dependencies.audit ?? persistAudit)(refused, runId);
  await (context.dependencies.notice ?? emitRunNotice)({
    runId,
    node: readCallingNode(runId, context.env).nodePath,
    text,
    labels: {},
  });
  process.stderr.write(`${text}\n`);
}

/**
 * Tells the run that a wait it was told of ended without the resend, so its latest notice
 * no longer promises one. The call's answer is already the refusal, so a notice that
 * cannot be emitted is one stderr line and changes nothing else.
 */
async function announceLimitWaitEnded(
  operation: string,
  runId: string,
  context: ForgeCommandContext
): Promise<void> {
  try {
    await (context.dependencies.notice ?? emitRunNotice)({
      runId,
      node: readCallingNode(runId, context.env).nodePath,
      text: `The wait on a forge rate limit (${operation}) ended before the resend; archon forge did not send it again.`,
      labels: {},
    });
  } catch {
    process.stderr.write(
      `Forge operation ${context.operationId}: the run could not be told that its rate-limit wait ended without a resend.\n`
    );
  }
}

/**
 * The longest rate-limit wait an agent's shell hosts. A shell tool ends a command after
 * minutes (Claude Code's Bash tool after 2 by default), and a command it ends may get no
 * signal it can answer, so a longer wait answers the refusal and its `retryAt` at once.
 */
const AGENT_SHELL_LIMIT_WAIT_CAP_MS = 60_000;

/**
 * The signals that end a command and can be answered: a shell tool's or a node's timeout,
 * Ctrl-C, a closed terminal.
 */
const TERMINATION_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;

/**
 * Dispatch's two rate-limit wait callbacks for a node's call, which a termination signal can
 * interrupt. The handlers exist from before the run is told of the wait until the wait ends or
 * cannot be recorded, so a signal then lets the command answer with the refusal instead of
 * dying with no answer. One that arrives while the wait is being recorded ends it as soon as
 * the recording finishes. At any other moment a signal ends the process as usual. SIGKILL
 * cannot be caught and still leaves only the refused attempt.
 */
function interruptibleLimitWait(
  runId: string,
  context: ForgeCommandContext
): Required<Pick<ForgeDispatchOptions, 'onLimitWait' | 'waitForLimit'>> {
  const stop = new AbortController();
  const interrupt = (): void => {
    stop.abort();
  };
  const release = (): void => {
    for (const signal of TERMINATION_SIGNALS) process.off(signal, interrupt);
  };
  return {
    onLimitWait: async refused => {
      // `on`, not `once`: a repeated signal must not end the process while this records.
      for (const signal of TERMINATION_SIGNALS) process.on(signal, interrupt);
      try {
        await announceLimitWait(refused, runId, context);
      } catch (error) {
        release();
        throw error;
      }
    },
    waitForLimit: async ms => {
      try {
        // Rejects at once when the signal came while the wait was being recorded.
        await sleep(ms, undefined, { signal: stop.signal });
        return 'elapsed';
      } catch (error) {
        if (!stop.signal.aborted) throw error;
        context.attempt.limitWaitInterrupted = true;
        return 'interrupted';
      } finally {
        release();
      }
    },
  };
}

interface ForgeCommandOptions {
  data?: string;
  /** `--data-file`, and the directory a relative path is read from. */
  dataFile?: { path: string; cwd: string };
  configPath?: string;
  trustedEnv?: NodeJS.ProcessEnv;
}

interface ForgeCommandDependencies {
  dispatch?: typeof dispatchForge;
  readConfig?: (configPath: string) => Promise<unknown>;
  sourcePlugins?: readonly SourcePlugin[];
  audit?: typeof persistAudit;
  notice?: typeof emitRunNotice;
  recordMerge?: typeof recordRunMerge;
  recordChange?: typeof recordRunChange;
  write?: typeof writeJsonLine;
  env?: NodeJS.ProcessEnv;
}

/** What the failure response may claim depends on how far the operation got. */
interface ForgeAttempt {
  request?: ForgeRequest;
  dispatched: boolean;
  credentialSource?: string;
  /** A rate-limit wait the run was told of ended without the resend. */
  limitWaitInterrupted?: boolean;
}

interface ForgeCommandContext {
  operationId: string;
  env: NodeJS.ProcessEnv;
  trustedEnv: NodeJS.ProcessEnv;
  write: (value: CliForgeResponse) => Promise<void>;
  dependencies: ForgeCommandDependencies;
  attempt: ForgeAttempt;
}

type ForgeDispatchOptions = NonNullable<Parameters<typeof dispatchForge>[1]>;
type ForgeDispatchResult = Awaited<ReturnType<typeof dispatchForge>>;

interface ForgeInput {
  op: string | undefined;
  supplied: object;
  /** Where metadata, check and dispatch find plugins, from the trusted environment. */
  discovery: HostForgeDiscovery;
}

export async function forgeCommand(
  subcommand: string | undefined,
  options: ForgeCommandOptions,
  dependencies: ForgeCommandDependencies = {}
): Promise<CommandExit<'forge'>> {
  const env = dependencies.env ?? process.env;
  const context: ForgeCommandContext = {
    operationId: randomUUID(),
    env,
    trustedEnv: options.trustedEnv ?? env,
    write: (value: CliForgeResponse): Promise<void> =>
      (dependencies.write ?? writeJsonLine)(cliForgeResponseSchema.parse(value)),
    dependencies,
    attempt: { dispatched: false },
  };
  let response: CliForgeResponse;
  try {
    const input = await readForgeInput(subcommand, options, context);
    if (input.op === 'metadata') return await answerMetadata(input, context);
    if (input.op === 'check') return await answerCheck(input, context);
    const result = await dispatchRequest(input, context);
    response = dispatchedResponse(result);
    const runId = env.WORKFLOW_ID;
    if (runId) {
      const recorded = await recordRunFacts(runId, result, context);
      if (recorded.itemRecord) response = { ...response, itemRecord: recorded.itemRecord };
      for (const line of recorded.stderr) process.stderr.write(`${line}\n`);
      if (recorded.failed) {
        // Retain the actual operation outcome on stdout. A failure to record it is a
        // separate failure and never rewrites an observed result as a refusal.
        await writeResponse(response, context);
        return COMMAND_EXITS.forge.unrecorded.code;
      }
    }
  } catch (error) {
    response = failureResponse(error, context);
  }
  await writeResponse(response, context);
  return response.ok ? 0 : 1;
}

/** A mistyped or missing word after `archon forge`; its message names the word. */
class UnknownForgeSubcommandError extends Error {}

async function readForgeInput(
  subcommand: string | undefined,
  options: ForgeCommandOptions,
  context: ForgeCommandContext
): Promise<ForgeInput> {
  if (subcommand === undefined || !Object.hasOwn(OWN_DOCUMENT_SUBCOMMANDS.forge, subcommand))
    throw new UnknownForgeSubcommandError(wordRefusal(['forge'], subcommand));
  const op = subcommand === 'checks' ? 'checks.state' : subcommand;
  if (options.data !== undefined && options.dataFile !== undefined) {
    throw new Error('Supply the request through --data or --data-file, not both');
  }
  // Authored content — a pull-request body, a review comment — reaches the
  // operation through a file so it never appears in this process's argv.
  const source =
    options.dataFile !== undefined
      ? await readDataFile(options.dataFile.path, options.dataFile.cwd)
      : options.data;
  const supplied: unknown = source !== undefined ? JSON.parse(source) : {};
  if (typeof supplied !== 'object' || supplied === null || Array.isArray(supplied)) {
    throw new Error('--data must be a JSON object');
  }
  // Config and plugin discovery resolve from the same trusted environment the plugin
  // runs in, never from this process's ambient env.
  const discovery = await hostForgeDiscovery(context.trustedEnv, {
    readConfig: context.dependencies.readConfig ?? readForgeBlock,
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
    sourcePlugins: context.dependencies.sourcePlugins,
  });
  return { op, supplied, discovery };
}

/** The forge plugins this install loads, discovered as every `archon forge` command does. */
export async function discoverInstalledForgePlugins(
  trustedEnv: NodeJS.ProcessEnv
): Promise<PluginDiscovery> {
  return discoverPlugins(await hostForgeDiscovery(trustedEnv, { readConfig: readForgeBlock }));
}

/**
 * Host introspection reads the same trusted discovery metadata as dispatch;
 * it is not a plugin operation and never resolves a credential.
 */
async function answerMetadata(input: ForgeInput, context: ForgeCommandContext): Promise<PlainExit> {
  const { op, supplied } = input;
  const { operationId, write } = context;
  const { host } = cliForgeMetadataRequestSchema.parse({ ...supplied, op, operationId });
  const discovery = await discoverPlugins(input.discovery);
  const plugin = discovery.byHost.get(host.toLowerCase());
  if (plugin) {
    await write({ operationId, ok: true, result: { op: 'metadata', value: plugin.metadata } });
    return 0;
  }
  const unavailable = discovery.unavailable.length > 0;
  await write({
    operationId,
    ok: false,
    error: {
      kind: unavailable ? 'process_failed' : 'no_plugin_for_host',
      message: unavailable
        ? discovery.unavailable.map(error => error.message).join('; ')
        : `no forge plugin claims ${host}`,
    },
  });
  return 1;
}

/**
 * A preflight for a workflow about to spend: the plugin, its capabilities and the
 * credential source, read the way dispatch reads them, and for a remote or repository
 * whose plugin advertises `pr.view` one read with that credential. The read is not audited: a check runs before the run it
 * guards exists.
 *
 * It may act as the install's GitHub App, which no other operation here may: it returns neither
 * content nor a token. A call with a run's identity does not get the App, because the engine
 * asks here whether the run's own credential works, and the App would answer for a run that
 * has none. That keeps the answer correct; it is not a security boundary.
 */
async function answerCheck(input: ForgeInput, context: ForgeCommandContext): Promise<PlainExit> {
  const { op, supplied } = input;
  const { operationId, env, write } = context;
  const request = cliForgeCheckRequestSchema.parse({ ...supplied, op, operationId });
  // Loaded here because it brings the config loader, which no other forge call needs.
  const githubApp = carriesRunGitHubIdentity(env)
    ? undefined
    : (await import('@archon/core/github-auth/process-app')).hostGitHubApp;
  const check = await checkForgeAccess(request, {
    ...input.discovery,
    credentialEnv: env,
    githubApp,
  });
  if (!check.ok) {
    const { error, unsupported, remedy } = check;
    await write({
      operationId,
      ok: false,
      error,
      ...(unsupported ? { unsupported } : {}),
      ...(remedy ? { remedy } : {}),
    });
    return 1;
  }
  const { host, plugin, credentialSource } = check;
  await write({
    operationId,
    ok: true,
    result: {
      op: 'check',
      value: {
        host,
        plugin,
        operations: request.operations,
        ...(credentialSource ? { credentialSource } : {}),
      },
    },
  });
  return 0;
}

async function dispatchRequest(
  input: ForgeInput,
  context: ForgeCommandContext
): Promise<ForgeDispatchResult> {
  const { op, supplied } = input;
  const { attempt, operationId } = context;
  attempt.request = forgeRequestSchema.parse({ ...supplied, operationId, op });
  attempt.dispatched = true;
  // Only a node's own call waits: the engine hands ARCHON_NODE_EXECUTION to node processes
  // alone, and blanks it for the run-owned calls it makes itself (`forgeThroughCli`).
  const waitingRun = context.env.ARCHON_NODE_EXECUTION ? context.env.WORKFLOW_ID : undefined;
  const result = await (context.dependencies.dispatch ?? dispatchForge)(attempt.request, {
    ...input.discovery,
    // Repo scope may supply the credential named by trusted user config. It
    // cannot replace executable discovery or the plugin's runtime identity.
    credentialEnv: context.env,
    // A node's call refused by a rate limit is waited out and resent once; the run is told
    // first what it waits on. Any other call gets the refusal at once: whoever is at the
    // terminal decides whether to wait. A signal during the wait or while it is being recorded
    // (a shell tool's or a node's timeout) ends it, and the answer is the refusal, recorded
    // and printed like any other.
    ...(waitingRun
      ? {
          ...(context.env.ARCHON_AGENT_SHELL
            ? { limitWaitCapMs: AGENT_SHELL_LIMIT_WAIT_CAP_MS }
            : {}),
          ...interruptibleLimitWait(waitingRun, context),
        }
      : {}),
  });
  attempt.credentialSource = result.credentialSource;
  return result;
}

/**
 * The response with what dispatch reports beside it: whether its text was masked, how a body
 * was stored, or a next step.
 */
function dispatchedResponse({ response, audit, remedy }: ForgeDispatchResult): CliForgeResponse {
  const masked = audit.textMasked ? { textMasked: audit.textMasked } : {};
  if (!response.ok) return { ...response, ...masked, ...(remedy ? { remedy } : {}) };
  return {
    ...response,
    ...masked,
    ...(audit.bodyStored ? { bodyStored: audit.bodyStored } : {}),
  };
}

/** What a run-owned operation left on the run, and what the caller is told about it. */
interface RunRecord {
  /** One line per record that could not be written, or that the result could not supply. */
  stderr: string[];
  /** A record could not be written: the command exits 2. */
  failed: boolean;
  itemRecord?: CliForgeItemRecord;
}

/**
 * What a run-owned operation leaves on the run: its audit; for a `pr.merge` on a run with an
 * item, the merge and landing branch on that item, from the forge's answer: the applied
 * merge's result, or a refusal's evidence of an earlier merge; and for an applied
 * `pr.create` on a run with an item, the pull request as the item's change.
 * Nothing here throws, because the operation has already reached the forge.
 */
async function recordRunFacts(
  runId: string,
  { response, audit }: ForgeDispatchResult,
  context: ForgeCommandContext
): Promise<RunRecord> {
  const record: RunRecord = { stderr: [], failed: false };
  try {
    await (context.dependencies.audit ?? persistAudit)(audit, runId);
  } catch {
    record.failed = true;
    record.stderr.push(
      `Forge operation ${context.operationId} completed but its run audit could not be persisted.`
    );
  }
  // After the refusal's record, so the run's latest notice no longer promises a resend.
  if (context.attempt.limitWaitInterrupted)
    await announceLimitWaitEnded(audit.operation, runId, context);
  if (response.ok && response.result.op === 'pr.create') {
    await recordRunChangeFact(runId, response.result.value.pr, context, record);
    return record;
  }
  const merge = runMergeFacts(response);
  if (!merge) return record;
  const { facts, merged } = merge;
  try {
    const recordMerge =
      context.dependencies.recordMerge ?? (await import('./forge-merge-record')).recordRunMerge;
    const outcome = await recordMerge(runId, facts, context.env);
    if (outcome === 'recorded') record.itemRecord = { recorded: true, landing: 'recorded' };
    if (outcome === 'landing_kept') record.itemRecord = { recorded: true, landing: 'kept' };
    if (outcome === 'already_recorded')
      record.itemRecord = { recorded: false, reason: 'already_recorded' };
    if (outcome === 'no_merge_time') {
      // The merge happened, so this is no failure: the caller is told, and the exit is unchanged.
      record.itemRecord = { recorded: false, reason: 'no_merge_time' };
      record.stderr.push(
        `Forge operation ${context.operationId} ${merged} ${facts.change}, but the forge plugin reported no merge time, so the merge and its landing branch were not recorded on the run's item. Update the forge plugin: find its id with \`archon plugin list\`, then run \`archon plugin update <id>\`.`
      );
    }
  } catch (error) {
    record.failed = true;
    record.itemRecord = { recorded: false, reason: 'write_failed' };
    const reason = error instanceof Error ? error.message : String(error);
    record.stderr.push(
      `Forge operation ${context.operationId} ${merged} ${facts.change} but the item record could not be written: ${reason}`
    );
  }
  return record;
}

/** The pull request a run's `pr.create` opened, recorded as its item's change. */
async function recordRunChangeFact(
  runId: string,
  pr: Parameters<typeof recordRunChange>[1],
  context: ForgeCommandContext,
  record: RunRecord
): Promise<void> {
  try {
    const recordChange =
      context.dependencies.recordChange ?? (await import('./forge-merge-record')).recordRunChange;
    await recordChange(runId, { url: pr.url, number: pr.number }, context.env);
  } catch (error) {
    record.failed = true;
    const reason = error instanceof Error ? error.message : String(error);
    record.stderr.push(
      `Forge operation ${context.operationId} opened ${pr.url} but it could not be recorded as the item's change: ${reason}`
    );
  }
}

/**
 * The merge a `pr.merge` answer reports, if any: the applied merge, or the earlier merge a
 * refusal observed (by hand, or by a run that died after merging). Any other refusal,
 * including one of a closed and unmerged pull request, reports none.
 */
function runMergeFacts(
  response: ForgeResponse
): { facts: RunMergeFacts; merged: 'merged' | 'found already merged' } | undefined {
  if (response.ok) {
    if (response.result.op !== 'pr.merge') return undefined;
    const { pr, landed, merged_at } = response.result.value;
    return {
      merged: 'merged',
      facts: { change: pr.url, commit: landed.commit, at: merged_at, branch: pr.base },
    };
  }
  const { mutation } = response;
  if (
    mutation?.op !== 'pr.merge' ||
    mutation.outcome !== 'refused' ||
    mutation.observed?.state !== 'merged'
  )
    return undefined;
  // Dispatch has checked that `observed` is the requested pull request. A plugin released
  // before `merge.merged_at` reports no time, and nothing is recorded.
  const { url, base } = mutation.observed;
  return {
    merged: 'found already merged',
    facts: {
      change: url,
      commit: mutation.merge?.landed?.commit ?? null,
      at: mutation.merge?.merged_at,
      branch: base,
    },
  };
}

/**
 * Once dispatch has begun, this process can no longer claim the request was
 * refused: a mutation may already have reached the forge.
 */
function failureResponse(
  error: unknown,
  { operationId, attempt: { request, dispatched } }: ForgeCommandContext
): CliForgeResponse {
  return {
    operationId,
    ok: false,
    error: {
      kind: dispatched ? 'process_failed' : 'invalid_request',
      message: failureMessage(error, dispatched),
    },
    ...(request && isMutationRequest(request)
      ? {
          mutation: {
            op: request.op,
            target: mutationTarget(request),
            ...mutationAttempt(request),
            outcome: dispatched ? ('outcome_unknown' as const) : ('refused' as const),
          },
        }
      : {}),
  };
}

function failureMessage(error: unknown, dispatched: boolean): string {
  if (dispatched) return 'Forge dispatch failed; reconcile the operation before retrying it';
  if (error instanceof UnknownForgeSubcommandError || error instanceof UsageError)
    return error.message;
  // Config refusals name the file and key path with what was expected, never the value.
  // A bad environment setting, such as the GitHub App's key, is named the same way.
  if (
    error instanceof ForgeConfigError ||
    error instanceof InvalidConfigError ||
    error instanceof ConfigParseError ||
    error instanceof EnvSettingError
  )
    return error.message;
  if (error instanceof SyntaxError) return 'Invalid JSON input or configuration';
  const fields = error instanceof z.ZodError ? `: ${invalidFields(error)}` : '';
  return `Invalid forge request or configuration${fields}; see archon forge --help`;
}

/** How many refused fields a message names before it only counts the rest. */
const NAMED_FIELDS = 6;

/**
 * Names each refused field and what the schema expected there, so the caller can correct
 * the request. Schema messages describe the expected type, never the supplied value.
 */
function invalidFields(error: z.ZodError): string {
  const issues = refusedIssues(error.issues);
  const named = issues
    .slice(0, NAMED_FIELDS)
    .map(issue => `${issue.path.join('.') || '(request)'}: ${issue.message}`);
  const rest = issues.length - named.length;
  return [...named, ...(rest > 0 ? [`and ${rest} more`] : [])].join('; ');
}

/** A request no alternative admits is named by the alternative it came closest to. */
function refusedIssues(issues: readonly z.core.$ZodIssue[]): z.core.$ZodIssue[] {
  return issues.flatMap(issue => {
    if (issue.code !== 'invalid_union' || issue.errors.length === 0) return [issue];
    const closest = issue.errors.reduce((best, errors) =>
      errors.length < best.length ? errors : best
    );
    return refusedIssues(closest).map(nested => ({
      ...nested,
      path: [...issue.path, ...nested.path],
    }));
  });
}

function writeResponse(
  response: CliForgeResponse,
  { write, attempt: { credentialSource } }: ForgeCommandContext
): Promise<void> {
  return write({ ...response, ...(credentialSource ? { credentialSource } : {}) });
}

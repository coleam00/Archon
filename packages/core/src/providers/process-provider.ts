import { tellOperator } from '@archon/paths/operator-warning';
import { Readable, Writable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { type OwnedTree, spawnOwnedTree } from '@archon/paths/owned-tree';
import { createLogger, isPathInside } from '@archon/paths';
import { validateCommand } from '@archon/paths/plugin-process';
import { readOwnProcesses } from '@archon/paths/process-table';
import {
  collectCredentialValues,
  MIN_PROCESS_SECRET_LENGTH,
  redactCredentialValues,
} from '@archon/paths/credential-redaction';
import { AGENT_HOME_ENV_KEYS } from '@archon/paths/archon-paths';
import { GIT_CREDENTIAL_ENV_KEY } from '@archon/paths/github-token-env';
import {
  buildProviderSubprocessEnv,
  providerCredentialInputSchema,
  providerCredentialKeysSchema,
  providerFailureClassSchema,
  providerLifecycleEventSchema,
  providerLifecycleWaitedMsSchema,
  type IAgentProvider,
  type CredentialStatus,
  type ProviderChunk,
  type SendQueryOptions,
  type TurnProcesses,
} from '@archon/provider-contract';
import {
  connectProvider,
  PluginProtocolError,
  PluginProtocolMismatchError,
  PluginRemoteError,
  type ConnectedProvider,
  type ProviderPluginDescriptor,
} from '@archon/provider-contract/plugin';

export type ProcessProviderOrigin = 'source' | 'installed';

/** How long a provider process may take to exit on its own before it is killed. */
const EXIT_GRACE_MS = 10_000;
/** How long what a stopped provider left may take to end before it is reported as running. */
const LEFTOVER_GRACE_MS = 5_000;
const LEFTOVER_POLL_MS = 100;

export class ProviderPluginExitedError extends Error {
  constructor(
    public readonly provider: string,
    public readonly exitCode: number | null,
    public readonly signal: NodeJS.Signals | null,
    public readonly stderr: string
  ) {
    super(
      `Provider plugin ${provider} exited (${signal ?? String(exitCode)}) before completing: ${stderr}`
    );
    this.name = 'ProviderPluginExitedError';
  }
}

// detail and evidence hold no text from the plugin's line; cause can, so it stays unread.
function protocolFailure(
  descriptor: ProviderPluginDescriptor,
  log: ReturnType<typeof createLogger>,
  { line, reason, detail, evidence }: PluginProtocolError
): Error {
  log.error(
    {
      provider: descriptor.id,
      line,
      reason,
      detail,
      ...(evidence ? { messageBytes: evidence.bytes, message: evidence.message } : {}),
      pluginVersion: descriptor.version,
    },
    'provider.plugin.protocol_failed'
  );
  const read = evidence ? `message ${evidence.message}, ${String(evidence.bytes)} bytes, ` : '';
  return new Error(
    `Provider plugin ${descriptor.id} protocol failed at line ${String(line)} (${reason}): ${detail} [${read}plugin version ${descriptor.version}]`
  );
}

/**
 * The processes of a stopped provider call that still run. On Windows the host's job names them.
 * Elsewhere a completed stop left nothing in the host's group, so only what a shell moved out of
 * it remains: it carries the call's node execution in its environment. Where the system hides the
 * environment, a process counts that started after the call and works in its folder. Nothing here
 * ends one: an inherited variable does not say whose process it is.
 */
async function leftoverPids(
  tree: OwnedTree,
  call: { cwd: string; nodeExecution: string | undefined; startedAt: number }
): Promise<number[]> {
  if (process.platform === 'win32') return tree.members();
  return readOwnProcesses()
    .filter(({ env, startedAt, cwd }) => {
      if (Object.keys(env).length > 0)
        return call.nodeExecution !== undefined && env.ARCHON_NODE_EXECUTION === call.nodeExecution;
      return (
        // Linux counts a start from a boot time in whole seconds.
        Date.parse(startedAt) >= call.startedAt - 1000 &&
        cwd !== null &&
        isPathInside(call.cwd, cwd, { includeRoot: true })
      );
    })
    .map(({ pid }) => pid);
}

function requirePipes({ stdin, stdout, stderr }: OwnedTree['child']) {
  if (!stdin || !stdout || !stderr) throw new Error('provider process has no stdio pipes');
  return { stdin, stdout, stderr };
}

function startProcess(
  descriptor: ProviderPluginDescriptor,
  argv: readonly [string, ...string[]],
  origin: ProcessProviderOrigin,
  exitGraceMs: number,
  options: Pick<SendQueryOptions, 'env' | 'execContext' | 'protectedEnvKeys'>,
  signal?: AbortSignal
): {
  connect(): Promise<ConnectedProvider>;
  failure(error: unknown): Promise<Error>;
  dispose(graceful: boolean): Promise<void>;
  logStopFailure(error: unknown): void;
  /** Keep the process tree listable past `dispose`, until the returned handle is released. */
  observe(cwd: string): TurnProcesses;
} {
  signal?.throwIfAborted();
  const invalid = validateCommand(argv[0]);
  if (invalid) throw new Error(`Provider plugin ${descriptor.id}: ${invalid}`);
  // One logger per process, not a module cache: a logger cached by an earlier caller
  // would outlive any test that replaces createLogger to observe these diagnostics.
  const log = createLogger('core.provider-process');
  // `userCredentials` travel to the plugin as request data, never in its process env.
  // A container turn's request env is for the container, not this host process, except an
  // agent node's home handoff (agentArchonHomeEnv): the plugin is the agent's provider, so
  // it must not see the install's ARCHON_HOME either.
  // The host's own Archon git credential reaches any repository the App does, so no provider
  // process inherits it: it is empty unless the request delivers a run's or a chat turn's, as
  // in a node's subprocess (`hostSubprocessEnv` in `@archon/workflows`).
  const requestEnv =
    options.execContext?.kind === 'container' ? agentHomeHandoff(options.env) : options.env;
  const env = buildProviderSubprocessEnv({ env: { [GIT_CREDENTIAL_ENV_KEY]: '', ...requestEnv } });
  const secrets = [
    ...collectCredentialValues(env, options.protectedEnvKeys),
    ...collectCredentialValues(
      options.env ?? {},
      options.protectedEnvKeys,
      Object.values(options.env ?? {}).filter(value => value.length >= MIN_PROCESS_SECRET_LENGTH)
    ),
  ];
  secrets.push(...secrets.map(value => JSON.stringify(value).slice(1, -1)));
  secrets.sort((a, b) => b.length - a.length);
  const redact = (text: string): string => redactCredentialValues(text, secrets);
  const providerLog = createLogger(`provider.${descriptor.id}`);
  const startedAt = Date.now();
  // The host starts nothing before its first request, so its job holds all it starts.
  const tree = spawnOwnedTree(argv[0], argv.slice(1), {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsJob: true,
  });
  const { child } = tree;
  const { stdin, stdout, stderr } = requirePipes(child);
  let stderrBytes = 0;
  let exited = false;
  let spawnError: Error | undefined;
  let killing: Promise<void> | undefined;
  // Provider stderr can echo arbitrary excerpts of messages or credentials. Only its
  // byte count is safe diagnostic evidence; exact-value redaction cannot protect prose.
  stderr.on('data', (data: Buffer) => {
    stderrBytes += data.byteLength;
  });
  const evidence = (): string => (stderrBytes ? '[REDACTED] provider stderr withheld' : '');
  child.on('error', error => {
    spawnError = new Error(redact(error.message));
  });
  stdin.on('error', () => {
    /* The RPC writer reports pipe failures to its caller. */
  });
  const closed = new Promise<void>(resolve => {
    child.once('close', () => {
      exited = true;
      log.debug(
        {
          provider: descriptor.id,
          exitCode: child.exitCode,
          signal: child.signalCode,
          stderrBytes,
        },
        'provider.plugin.closed'
      );
      resolve();
    });
  });
  const kill = (): Promise<void> => {
    killing ??= (async (): Promise<void> => {
      try {
        // Resolves false for a host that never started, and on Windows for one that exited.
        await tree.stop();
      } finally {
        stdin.destroy();
        stdout.destroy();
        stderr.destroy();
      }
    })();
    return killing;
  };
  let cancelTimer: ReturnType<typeof setTimeout> | undefined;
  const logStopFailure = (error: unknown): void => {
    log.error(
      {
        provider: descriptor.id,
        error: redact(error instanceof Error ? error.message : String(error)),
      },
      'provider.plugin.termination_failed'
    );
    tellOperator(
      `The process of provider ${descriptor.id} could not be stopped and may still run: ${redact(error instanceof Error ? error.message : String(error))}`
    );
  };
  const forceStop = (): void => {
    void kill().catch(logStopFailure);
  };
  let disposing: Promise<void> | undefined;
  let observed = false;
  const stopped = Promise.withResolvers<void>();
  // Read only by an observer; `dispose` reports the failure to everyone else.
  stopped.promise.catch(() => undefined);
  const abort = (): void => {
    if (disposing) forceStop();
    else cancelTimer ??= setTimeout(forceStop, exitGraceMs);
  };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  function dispose(graceful: boolean): Promise<void> {
    disposing ??= (async (): Promise<void> => {
      if (graceful && !signal?.aborted) {
        stdin.end();
        const timer = setTimeout(forceStop, exitGraceMs);
        try {
          await closed;
        } finally {
          clearTimeout(timer);
        }
      } else await kill();
      // What the host started can outlive it, including after a successful call.
      await kill();
      await closed;
      signal?.removeEventListener('abort', abort);
      if (cancelTimer) clearTimeout(cancelTimer);
    })().finally(() => {
      if (!observed) tree.release();
    });
    void disposing.then(stopped.resolve, stopped.reject);
    return disposing;
  }
  const descriptorMismatch = new Error(
    origin === 'source'
      ? options.env?.WORKFLOW_ID
        ? `Archon's source changed under this run (built-in provider ${descriptor.id}); the run can continue with archon workflow resume --run ${options.env.WORKFLOW_ID}`
        : `The Archon process is running older code than the checkout (built-in provider ${descriptor.id}); restart the Archon process`
      : `Provider plugin ${descriptor.id} changed since install; run archon plugin update for this plugin`
  );
  return {
    async connect(): Promise<ConnectedProvider> {
      const connection = await connectProvider(
        {
          readable: Readable.toWeb(stdout),
          writable: Writable.toWeb(stdin),
        },
        {
          onLog(record): void {
            // Plugin text and arbitrary JSON can encode message excerpts or credentials.
            // Only the severity, a failure class, lifecycle event and credential input from
            // the contract's closed enums, a lifecycle event's numeric `waitedMs`, and a
            // credential input's key names from the contract's closed list, cross this
            // boundary. An open plugin-chosen token would let a credential-shaped word
            // through, so no other plugin field is forwarded. A record with no enum value
            // would reach the log as severity alone, which no operator can act on, so it is
            // dropped.
            const failureClass = providerFailureClassSchema.safeParse(record.bindings.failureClass);
            const lifecycle = providerLifecycleEventSchema.safeParse(record.bindings.lifecycle);
            const credentialInput = providerCredentialInputSchema.safeParse(
              record.bindings.credentialInput
            );
            if (!failureClass.success && !lifecycle.success && !credentialInput.success) return;
            const waitedMs = providerLifecycleWaitedMsSchema.safeParse(record.bindings.waitedMs);
            const credentialKeys = providerCredentialKeysSchema.safeParse(
              record.bindings.credentialKeys
            );
            providerLog[record.level](
              {
                ...(failureClass.success ? { failureClass: failureClass.data } : {}),
                ...(lifecycle.success ? { lifecycle: lifecycle.data } : {}),
                ...(lifecycle.success && waitedMs.success ? { waitedMs: waitedMs.data } : {}),
                ...(credentialInput.success
                  ? {
                      credentialInput: credentialInput.data,
                      credentialKeys: credentialKeys.success ? credentialKeys.data : [],
                    }
                  : {}),
              },
              'provider.plugin.log'
            );
          },
        }
      );
      if (!isDeepStrictEqual(connection.descriptor, descriptor)) {
        throw descriptorMismatch;
      }
      return connection;
    },
    async failure(error: unknown): Promise<Error> {
      // This host-authored diagnostic includes the public run ID that env redaction would hide.
      if (error === descriptorMismatch) return descriptorMismatch;
      // EOF does not imply process exit: a provider can close stdout and stay alive.
      // A protocol mismatch closed the host's side, so the plugin ends like on EOF; waiting
      // for it keeps the exit from racing termination.
      if (
        (error instanceof PluginProtocolError && error.reason === 'closed') ||
        error instanceof PluginProtocolMismatchError ||
        child.exitCode !== null ||
        child.signalCode !== null ||
        spawnError
      ) {
        if (child.exitCode === null && child.signalCode === null && !spawnError)
          await dispose(true);
        await closed;
      }
      if (spawnError) return spawnError;
      // Carries only validated protocol values; the exit report would lose both versions.
      if (error instanceof PluginProtocolMismatchError) return error;
      // A plugin that exits after an invalid line still failed on that line; its exit
      // report would drop the protocol evidence.
      if (error instanceof PluginProtocolError && error.reason === 'invalid_message')
        return protocolFailure(descriptor, log, error);
      if (exited)
        return new ProviderPluginExitedError(
          descriptor.id,
          child.exitCode,
          child.signalCode,
          evidence()
        );
      if (error instanceof PluginRemoteError)
        return new PluginRemoteError(
          error.code,
          `Provider plugin ${descriptor.id} request failed (RPC ${String(error.code)})`
        );
      if (error instanceof PluginProtocolError) return protocolFailure(descriptor, log, error);
      return new Error(redact(error instanceof Error ? error.message : String(error)));
    },
    dispose,
    logStopFailure,
    observe(cwd): TurnProcesses {
      observed = true;
      const call = { cwd, nodeExecution: options.env?.ARCHON_NODE_EXECUTION, startedAt };
      return {
        running: async (): Promise<readonly number[]> => {
          await stopped.promise;
          const deadline = Date.now() + LEFTOVER_GRACE_MS;
          for (;;) {
            const pids = await leftoverPids(tree, call);
            if (pids.length === 0 || Date.now() >= deadline) return pids;
            await new Promise(resolve => setTimeout(resolve, LEFTOVER_POLL_MS));
          }
        },
        release: () => {
          tree.release();
        },
      };
    },
  };
}

export class ProcessAgentProvider implements IAgentProvider {
  constructor(
    private readonly descriptor: ProviderPluginDescriptor,
    private readonly argv: readonly [string, ...string[]],
    private readonly origin: ProcessProviderOrigin,
    /** Tests shorten this to observe a forced stop without waiting out the real grace. */
    private readonly exitGraceMs = EXIT_GRACE_MS
  ) {}

  getType(): string {
    return this.descriptor.id;
  }
  getCapabilities(): ProviderPluginDescriptor['capabilities'] {
    return this.descriptor.capabilities;
  }

  async *sendQuery(
    prompt: string,
    cwd: string,
    resumeSessionId?: string,
    options: SendQueryOptions = {}
  ): AsyncGenerator<ProviderChunk> {
    if (options.abortSignal?.aborted) return;
    const process = startProcess(
      this.descriptor,
      this.argv,
      this.origin,
      this.exitGraceMs,
      options,
      options.abortSignal
    );
    options.onProcesses?.(process.observe(cwd));
    let settled = false;
    let failed = false;
    try {
      const connection = await process.connect();
      for await (const chunk of connection.sendQuery(prompt, cwd, resumeSessionId, options)) {
        if (options.abortSignal?.aborted) return;
        if (chunk.type === 'settled') {
          settled = true;
          await process.dispose(true);
          if (options.abortSignal?.aborted) return;
        }
        yield chunk;
      }
    } catch (error) {
      if (!options.abortSignal?.aborted) {
        const failure = await process.failure(error);
        failed = true;
        throw failure;
      }
    } finally {
      // A tree that could not be stopped must not hide why the turn failed. An observer that
      // asks what still runs gets that failure.
      await process.dispose(settled).catch((error: unknown) => {
        if (!failed) throw error;
        process.logStopFailure(error);
      });
    }
  }

  async checkCredential(
    request: Parameters<IAgentProvider['checkCredential']>[0]
  ): Promise<CredentialStatus> {
    const process = startProcess(
      this.descriptor,
      this.argv,
      this.origin,
      this.exitGraceMs,
      { env: request.env, execContext: request.execContext },
      request.signal
    );
    try {
      return await (await process.connect()).checkCredential(request);
    } catch (error) {
      request.signal.throwIfAborted();
      throw await process.failure(error);
    } finally {
      await process.dispose(true);
    }
  }

  async diagnose(
    request: Parameters<NonNullable<IAgentProvider['diagnose']>>[0]
  ): ReturnType<NonNullable<IAgentProvider['diagnose']>> {
    const process = startProcess(
      this.descriptor,
      this.argv,
      this.origin,
      this.exitGraceMs,
      {},
      request.signal
    );
    try {
      return await (await process.connect()).diagnose(request);
    } catch (error) {
      request.signal.throwIfAborted();
      throw await process.failure(error);
    } finally {
      await process.dispose(true);
    }
  }

  async listModels(
    request: Parameters<IAgentProvider['listModels']>[0]
  ): ReturnType<IAgentProvider['listModels']> {
    // The plugin process starts with the scope's env, as a turn's does.
    const process = startProcess(
      this.descriptor,
      this.argv,
      this.origin,
      this.exitGraceMs,
      { env: request.env, protectedEnvKeys: request.protectedEnvKeys },
      request.signal
    );
    try {
      return await (await process.connect()).listModels(request);
    } catch (error) {
      request.signal.throwIfAborted();
      throw await process.failure(error);
    } finally {
      await process.dispose(true);
    }
  }

  async resolveCredentialModel(
    request: Parameters<NonNullable<IAgentProvider['resolveCredentialModel']>>[0]
  ): Promise<string | undefined> {
    const process = startProcess(this.descriptor, this.argv, this.origin, this.exitGraceMs, {});
    try {
      return await (await process.connect()).resolveCredentialModel(request);
    } catch (error) {
      throw await process.failure(error);
    } finally {
      await process.dispose(true);
    }
  }
}

/** The agent home handoff keys `env` carries, and nothing else from it. */
function agentHomeHandoff(env: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(
    AGENT_HOME_ENV_KEYS.flatMap(key => (env?.[key] === undefined ? [] : [[key, env[key]]]))
  );
}

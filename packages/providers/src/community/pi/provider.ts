import type {
  CredentialStatus,
  ProviderDiagnostics,
  ProviderModelCatalog,
} from '@archon/provider-contract';
import { redactCredentialValues } from '@archon/paths/credential-redaction';

import { createLogger } from '@archon/paths';

import type {
  IAgentProvider,
  MessageChunk,
  ProviderCapabilities,
  SendQueryOptions,
} from '../../types';

import { PI_CAPABILITIES } from './capabilities';
import { parsePiConfig } from './config';
import { closeOpenToolCalls } from '../../shared/tool-calls';
import { failureClassOfThrown, failureResult } from '../../shared/failure';
import { piExtensionFailureEvidence } from './extension-error-broker';
import {
  applyPiEnvOverride,
  createPiModelRuntime,
  deliveredCredentialStore,
  piAuthEnv,
  resolvePiModel,
  resolvePiTurnAuth,
} from './auth';
import { PI_PROVIDER_ENV_VARS } from './pi-vendor-map.generated';
import { createRequestModelRuntime } from './request-auth';
import { ensurePiOAuthFlowsRegistered, ensurePiPackageDirShim } from './sdk-setup';
import { streamPiTurn } from './turn';

// IMPORTANT: Do NOT add static `import { ... } from '@earendil-works/*'` here,
// and do NOT statically import sibling modules that themselves import runtime
// values from Pi (options-translator, resource-loader, session-resolver,
// ui-context-stub, event-bridge, session-setup). Pi's `@earendil-works/pi-coding-agent/dist/config.js`
// runs `readFileSync(getPackageJsonPath(), "utf-8")` at module load; inside a
// compiled Archon binary `getPackageJsonPath()` resolves to
// `dirname(process.execPath) + "/package.json"` — a path that doesn't exist —
// and archon crashes at startup before any command runs (v0.3.7 symptom).
//
// All Pi SDK value bindings and Pi-dependent helper modules are dynamically
// imported when a Pi workflow is actually invoked (`streamPiTurn` in ./turn.ts,
// and the methods below). Type-only imports are fine — TS erases them.
//
// Lazy-loading defers the crash from boot-time to sendQuery-time — but the
// crash still happens when Pi is actually used. `ensurePiPackageDirShim()`
// (./sdk-setup.ts) fixes the *runtime* half: before any dynamic Pi import,
// write a stub package.json to tmpdir and point Pi at it via its own
// documented `PI_PACKAGE_DIR` escape hatch.

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('provider.pi');
  return cachedLog;
}

/**
 * Pi community provider — wraps `@earendil-works/pi-coding-agent`'s full
 * coding-agent harness. Each `sendQuery()` call creates a fresh session
 * (no reuse) so concurrent calls don't collide.
 */
export class PiProvider implements IAgentProvider {
  /**
   * The install scope lists the models Pi's own login (auth.json, models.json, the env)
   * makes available. The user scope lists the catalogued models of the backends the
   * delivered credentials serve, read from a runtime over only those credentials, so the
   * host's env and auth.json never decide what a user's connection offers. Listing reads
   * the catalog and runs no model request.
   */
  async listModels(
    request: Parameters<IAgentProvider['listModels']>[0]
  ): Promise<ProviderModelCatalog> {
    const { signal } = request;
    let credentialValues: readonly string[] = [];
    try {
      const piConfig = parsePiConfig(request.assistantConfig ?? {});
      const authEnv = piAuthEnv(
        piConfig.env,
        request.env,
        request.protectedEnvKeys,
        request.userCredentials
      );
      credentialValues = authEnv.credentialValues;
      const { delivered } = authEnv;
      if (request.scope === 'user' && !delivered) return { state: 'not_connected' };
      signal.throwIfAborted();
      ensurePiPackageDirShim();
      const oauthFlowsReady = ensurePiOAuthFlowsRegistered();
      const piCodingAgent = await import('@earendil-works/pi-coding-agent');
      const { getSupportedThinkingLevels } = await import('@earendil-works/pi-ai');
      await oauthFlowsReady;
      const { runtime, release } = await createRequestModelRuntime(
        options => piCodingAgent.ModelRuntime.create({ ...options, signal }),
        delivered ? deliveredCredentialStore(delivered.entries) : undefined,
        undefined
      );
      try {
        let models;
        if (delivered) {
          models = runtime.getModels().filter(model => delivered.entries[model.provider]);
        } else {
          // A turn's env key overrides Pi's stored login; the listing sees the same keys.
          for (const backend of Object.keys(PI_PROVIDER_ENV_VARS))
            await applyPiEnvOverride(runtime, backend, authEnv, false);
          models = await runtime.getAvailable(undefined, { signal });
        }
        // Pi records a catalog it could not load (models.json, provider composition, an
        // availability check) here rather than throwing, and leaves the list short or empty.
        const catalogError = runtime.getError();
        if (catalogError) throw new Error(catalogError);
        if (!delivered && models.length === 0) return { state: 'not_connected' };
        return {
          state: 'models',
          models: models.map(model => ({
            id: `${model.provider}/${model.id}`,
            label: model.name,
            ...(model.reasoning ? { reasoningLevels: getSupportedThinkingLevels(model) } : {}),
          })),
        };
      } finally {
        release();
      }
    } catch (error) {
      return {
        state: 'failed',
        reason:
          redactCredentialValues(
            error instanceof Error ? error.message : String(error),
            credentialValues
          ) || 'Pi model lookup failed',
      };
    }
  }

  async diagnose(
    request: Parameters<NonNullable<IAgentProvider['diagnose']>>[0]
  ): Promise<ProviderDiagnostics> {
    request.signal.throwIfAborted();
    const checks: ProviderDiagnostics['checks'] = [];
    try {
      ensurePiPackageDirShim();
      await import('@earendil-works/pi-coding-agent');
      checks.push({ id: 'pi-sdk', label: 'Pi SDK', status: 'ok', message: 'Pi SDK loaded' });
    } catch (error) {
      request.signal.throwIfAborted();
      return {
        checks: [
          {
            id: 'pi-sdk',
            label: 'Pi SDK',
            status: 'fail',
            message: `Pi SDK could not load: ${redactCredentialValues(error instanceof Error ? error.message : String(error))}`,
            remedy: 'Reinstall the Pi provider',
          },
        ],
      };
    }
    const credential = await this.checkCredential({
      ...request,
      env: Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined
        )
      ),
      signal: request.signal,
    });
    request.signal.throwIfAborted();
    checks.push({
      id: 'pi-credentials',
      label: 'Pi backend credentials',
      // Fails where run preflight refuses (`not_connected`, `unusable`) and where no model or
      // runtime resolves (`check_failed`). Only a backend that cannot be checked is skipped.
      status:
        credential.state === 'usable' ? 'ok' : credential.state === 'not_checked' ? 'skip' : 'fail',
      message: `Backend credential status: ${credential.state}${'evidence' in credential ? `: ${credential.evidence}` : ''}`,
      ...(credential.state === 'usable'
        ? {}
        : { remedy: 'Configure a Pi model and its backend credentials' }),
    });
    return { checks };
  }

  async resolveCredentialModel(
    request: Parameters<NonNullable<IAgentProvider['resolveCredentialModel']>>[0]
  ): Promise<string> {
    ensurePiPackageDirShim();
    const sdk = await import('@earendil-works/pi-coding-agent');
    const config = parsePiConfig(request.assistantConfig ?? {});
    const parsed = resolvePiModel(request.model ?? config.model, request.cwd, sdk);
    return `${parsed.provider}/${parsed.modelId}`;
  }

  async checkCredential(
    request: Parameters<IAgentProvider['checkCredential']>[0]
  ): Promise<CredentialStatus> {
    const { signal } = request;
    let { credentialValues } = piAuthEnv(undefined, request.env);
    try {
      const piConfig = parsePiConfig(request.assistantConfig ?? {});
      const authEnv = piAuthEnv(piConfig.env, request.env);
      credentialValues = authEnv.credentialValues;
      signal.throwIfAborted();
      ensurePiPackageDirShim();
      // A compiled binary cannot follow pi-ai's computed OAuth import, so the
      // loaders have to be registered before a stored grant is resolved. Turns
      // already do this in loadPiTurnModules; doctor and preflight come through
      // here and never reach that path.
      const oauthFlowsReady = ensurePiOAuthFlowsRegistered();
      const piCodingAgent = await import('@earendil-works/pi-coding-agent');
      await oauthFlowsReady;
      const parsed = resolvePiModel(request.model ?? piConfig.model, process.cwd(), piCodingAgent);
      const requestModelRuntime = await createPiModelRuntime(
        piCodingAgent,
        parsed.provider,
        authEnv,
        signal
      );
      const { runtime } = requestModelRuntime;
      try {
        await applyPiEnvOverride(
          runtime,
          parsed.provider,
          authEnv,
          requestModelRuntime.usesDeliveredStore
        );
        const { status } = await resolvePiTurnAuth(
          runtime,
          parsed.provider,
          new piCodingAgent.ModelRegistry(runtime).find(parsed.provider, parsed.modelId) !==
            undefined,
          credentialValues,
          signal
        );
        return status;
      } finally {
        requestModelRuntime.release();
      }
    } catch (error) {
      return {
        state: 'check_failed',
        source: 'native',
        evidence: redactCredentialValues(
          error instanceof Error ? error.message : String(error),
          credentialValues
        ),
      };
    }
  }

  /**
   * One call is one Pi prompt. A failure, including one thrown while setting the
   * session up, ends in a `result` carrying a typed `failure`, and the engine decides
   * whether to try again. Every turn ends in `settled`. Cancellation still throws.
   */
  async *sendQuery(
    prompt: string,
    cwd: string,
    resumeSessionId?: string,
    requestOptions?: SendQueryOptions
  ): AsyncGenerator<MessageChunk> {
    let resultReported = false;
    try {
      for await (const chunk of closeOpenToolCalls(
        streamPiTurn(prompt, cwd, resumeSessionId, requestOptions),
        { resultEndsTurn: true }
      )) {
        if (chunk.type === 'result') resultReported = true;
        yield chunk;
      }
    } catch (error) {
      if (requestOptions?.abortSignal?.aborted === true) throw error;
      const err = error as Error;
      // The turn already reported its one result; a later error does not change it.
      if (resultReported) getLog().error({ err }, 'pi.error_after_result');
      else
        yield failureResult(
          failureClassOfThrown(err),
          'pi_query_failed',
          piExtensionFailureEvidence(err) ?? err.message
        );
    }
    // The bridge ends when `prompt()` resolves, after every run of Pi's agent loop
    // (auto-retry, compaction, queued follow-ups) has finished: nothing more runs.
    yield { type: 'settled' };
  }

  getType(): string {
    return 'pi';
  }

  getCapabilities(): ProviderCapabilities {
    return PI_CAPABILITIES;
  }
}

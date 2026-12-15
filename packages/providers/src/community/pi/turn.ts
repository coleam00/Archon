/**
 * One Pi turn as a stream: load the Pi SDK, resolve the model and credential,
 * translate the node's config, open the session and bridge its prompt's events.
 *
 * Only type imports from the Pi SDK and from Pi-dependent siblings; their values
 * are loaded inside `streamPiTurn` (see the lazy-load note in ./provider.ts).
 */
import { createLogger } from '@archon/paths';
import { systemPromptText } from '@archon/provider-contract';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { MessageChunk, SendQueryOptions } from '../../types';
import { ClassifiedProviderError } from '../../shared/failure';
import { resumedOutcome, withResumedOutcome } from '../../shared/resumed';
import { authorizePiTurn, openTurnModelRuntime, piAuthEnv, resolvePiModel } from './auth';
import { parsePiConfig, resolvePiExtensionSettings, type PiProviderDefaults } from './config';
import type { PiToolSettings } from './options-translator';
import { beginPiExtensionTurn } from './extension-error-broker';
import type { PiModelRef } from './model-ref';
import type { RequestModelRuntime } from './request-auth';
import {
  ensureBedrockProviderRegistered,
  ensurePiOAuthFlowsRegistered,
  ensurePiPackageDirShim,
} from './sdk-setup';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('provider.pi');
  return cachedLog;
}

/** The Pi SDK and the Pi-dependent sibling modules a turn loads on demand. */
type PiTurnModules = Awaited<ReturnType<typeof loadPiTurnModules>>;

/**
 * Lazy-load Pi SDK and all Pi-dependent helper modules here. Must not move
 * these imports to module scope — see the header comment in ./provider.ts for
 * the failure mode (archon compiled binary crashes at startup when Pi's
 * config.js reads a package.json that doesn't exist next to the executable).
 *
 * Class constructors (AuthStorage, ModelRegistry, SettingsManager) are
 * accessed via `pi.X` rather than destructured.
 */
async function loadPiTurnModules() {
  // Install the PI_PACKAGE_DIR shim BEFORE the dynamic imports below: Pi's
  // config.js runs `readFileSync(getPackageJsonPath())` at its own module
  // init, and getPackageJsonPath() checks process.env.PI_PACKAGE_DIR first.
  // Without this, the dynamic import below would crash with ENOENT on
  // `dirname(process.execPath)/package.json` inside a compiled binary.
  ensurePiPackageDirShim();

  // Register Pi's Bedrock backend override (issue #2154) and subscription OAuth
  // flow loaders once per process so `amazon-bedrock/*` models and
  // `type: "oauth"` credentials work inside a compiled Archon binary. Kicked
  // off here to run concurrently with the SDK imports below; awaited before the
  // session streams (both are consulted lazily, when the backend loads or the
  // credential is first resolved).
  const bedrockReady = ensureBedrockProviderRegistered();
  const oauthFlowsReady = ensurePiOAuthFlowsRegistered();

  const [
    pi,
    eventBridge,
    optionsTranslator,
    sessionResolver,
    sessionSetup,
    nativeTools,
    structuredOutputTool,
    backendErrors,
  ] = await Promise.all([
    import('@earendil-works/pi-coding-agent'),
    import('./event-bridge'),
    import('./options-translator'),
    import('./session-resolver'),
    import('./session-setup'),
    import('./native-tools'),
    import('./structured-output-tool'),
    import('./backend-errors'),
  ]);

  // Ensure both registrations are in place before any session work — the SDK
  // reads them only when a backend is first streamed or an OAuth credential is
  // first resolved, but awaiting here keeps the ordering obvious and the cost is
  // one resolved-promise await after the first call.
  await Promise.all([bedrockReady, oauthFlowsReady]);
  return {
    pi,
    eventBridge,
    optionsTranslator,
    sessionResolver,
    sessionSetup,
    nativeTools,
    structuredOutputTool,
    backendErrors,
  };
}

/** One Pi prompt as a stream of chunks; ./provider.ts owns the failure result and `settled`. */
export async function* streamPiTurn(
  prompt: string,
  cwd: string,
  resumeSessionId: string | undefined,
  requestOptions: SendQueryOptions | undefined
): AsyncGenerator<MessageChunk> {
  const modules = await loadPiTurnModules();
  const piConfig = parsePiConfig(requestOptions?.assistantConfig ?? {});
  applyConfigEnv(piConfig.env);

  const parsed = resolvePiModel(requestOptions?.model ?? piConfig.model, cwd, modules.pi);
  const authEnv = piAuthEnv(
    piConfig.env,
    requestOptions?.env,
    requestOptions?.protectedEnvKeys,
    requestOptions?.userCredentials,
    requestOptions?.currentUserCredential
  );
  const requestModelRuntime = await openTurnModelRuntime(modules.pi, parsed.provider, authEnv);
  modules.backendErrors.redactBackendErrors(
    requestModelRuntime.runtime,
    requestModelRuntime.secretValues
  );

  // Everything below uses the runtime, so this `finally` runs on every exit:
  // completion, a setup or lookup throw, and a consumer that stops reading.
  try {
    const modelRegistry = new modules.pi.ModelRegistry(requestModelRuntime.runtime);
    const model = findCatalogModel(modelRegistry, parsed);
    await authorizePiTurn(
      requestModelRuntime,
      parsed.provider,
      model !== undefined,
      authEnv,
      requestOptions?.abortSignal
    );
    yield* streamSession(modules, {
      prompt,
      cwd,
      resumeSessionId,
      requestOptions,
      piConfig,
      parsed,
      model,
      modelRuntime: requestModelRuntime.runtime,
      modelRegistry,
    });
  } finally {
    // The per-call models.json holds the substituted secret in cleartext.
    try {
      requestModelRuntime.release();
    } catch (err) {
      getLog().warn({ err, piProvider: parsed.provider }, 'pi.per_call_models_cleanup_failed');
    }
  }
}

/**
 * Apply config-level env vars to process.env for in-process extensions
 * (plannotator reads PLANNOTATOR_REMOTE at session_start, etc.).
 * Shell env wins: we only set keys not already present. Request-level
 * `requestOptions.env` remains a separate channel — it flows through
 * bash spawn hooks for subprocess isolation, not into process.env.
 */
function applyConfigEnv(configEnv: PiProviderDefaults['env']): void {
  if (!configEnv) return;
  const applied: string[] = [];
  for (const [key, value] of Object.entries(configEnv)) {
    if (process.env[key] === undefined) {
      process.env[key] = value;
      applied.push(key);
    }
  }
  if (applied.length > 0) {
    getLog().debug({ keys: applied }, 'pi.config_env_applied');
  }
}

type ModelRegistry = InstanceType<PiTurnModules['pi']['ModelRegistry']>;
type CatalogModel = ReturnType<ModelRegistry['find']>;

/**
 * [LOOKUP-1] Check the static catalog first (phase 1 of 2). Extension providers
 * (e.g. kiro) aren't in the catalog — ./session-setup.ts looks again (LOOKUP-2)
 * after bindExtensions().
 */
function findCatalogModel(modelRegistry: ModelRegistry, parsed: PiModelRef): CatalogModel {
  const model = modelRegistry.find(parsed.provider, parsed.modelId);
  if (model) return model;
  // Surface any models.json load error as a warning — helps debug
  // custom-provider configs (e.g. missing baseUrl in models.json).
  const loadError = modelRegistry.getError?.();
  if (loadError) {
    getLog().warn(
      { piProvider: parsed.provider, modelId: parsed.modelId, loadError },
      'pi.model_registry_load_error'
    );
  }
  // Not an error yet — extension providers will register during
  // bindExtensions(). Log at info so the deferral is visible in logs.
  getLog().info(
    { piProvider: parsed.provider, modelId: parsed.modelId },
    'pi.model_not_in_static_catalog_deferring'
  );
  return undefined;
}

/** The turn's inputs once its model and credential are settled. */
interface AuthorizedTurn {
  prompt: string;
  cwd: string;
  resumeSessionId: string | undefined;
  requestOptions: SendQueryOptions | undefined;
  piConfig: PiProviderDefaults;
  parsed: PiModelRef;
  model: CatalogModel;
  modelRuntime: RequestModelRuntime['runtime'];
  modelRegistry: ModelRegistry;
}

async function* streamSession(
  modules: PiTurnModules,
  turn: AuthorizedTurn
): AsyncGenerator<MessageChunk> {
  const { cwd, resumeSessionId, requestOptions, parsed } = turn;
  const nodeConfig = requestOptions?.nodeConfig;
  const settingsManager = modules.sessionSetup.seedPiSettings(modules.pi, cwd);
  // A tool Archon builds is not Pi's own, so Pi's shell settings would not reach it: carry them.
  // The install's shell deadline rides along the same way (`assistants.pi.shellTimeoutMs`).
  const defaultToolNames = settingsManager.getDefaultTools();
  const shellPath = settingsManager.getShellPath();
  const shellCommandPrefix = settingsManager.getShellCommandPrefix();
  const toolSettings: PiToolSettings = {
    ...(defaultToolNames === undefined ? {} : { defaultToolNames }),
    ...(shellPath === undefined ? {} : { shellPath }),
    ...(shellCommandPrefix === undefined ? {} : { shellCommandPrefix }),
    imageAutoResize: settingsManager.getImageAutoResize(),
    ...(turn.piConfig.shellTimeoutMs === undefined
      ? {}
      : { timeoutMs: turn.piConfig.shellTimeoutMs }),
  };
  const options = yield* translateNodeOptions(modules, cwd, requestOptions, toolSettings);

  const { sessionManager, resumeFailed } = await modules.sessionResolver.resolvePiSession(
    cwd,
    resumeSessionId,
    requestOptions?.forkSession,
    requestOptions?.purpose === 'title-generation'
  );
  const resumed = resumeSessionId !== undefined && !resumeFailed;
  if (resumeFailed) {
    yield {
      type: 'warning',
      code: 'pi.resume_failed',
      message: 'Could not resume Pi session. Starting fresh conversation.',
    };
  }

  // Default ON: extensions (community packages like @plannotator/pi-extension
  // or your own local ones) are a core reason users run Pi. Opt out with
  // `assistants.pi.enableExtensions: false` in `.archon/config.yaml`.
  // Previously default-off, which silently broke
  // users who installed or built an extension and expected it to fire.
  //
  // Extension posture is resolved PER NODE (issue #2073): assistant-level
  // defaults can be overridden via `assistants.pi.nodes.<nodeId>` so that
  // e.g. only the planner node gets plannotator's `plan` flag and a
  // UI-capable context (hasUI), while an implement node runs without the
  // planning-mode edit guard. Direct chat (no nodeId) uses the defaults.
  //
  // The portable node-YAML `pi:` block (#2133) rides on `nodeConfig.pi` and is
  // the highest-precedence layer — it travels with the workflow, so a node
  // rename can't orphan it the way the node-id-keyed config map can.
  const extensions = resolvePiExtensionSettings(turn.piConfig, nodeConfig?.nodeId, nodeConfig?.pi);
  const resources = await modules.sessionSetup.loadPiResources(
    cwd,
    {
      ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
      ...(options.skillPaths.length > 0 ? { additionalSkillPaths: options.skillPaths } : {}),
    },
    extensions.enableExtensions,
    turn.modelRegistry,
    requestOptions?.abortSignal
  );

  getLog().info(
    {
      piProvider: parsed.provider,
      modelId: parsed.modelId,
      cwd,
      thinkingLevel: options.thinkingLevel,
      toolCount: options.filteredTools?.length,
      systemPromptSource: options.systemPrompt !== undefined ? 'explicit' : 'pi-builtin',
      skillCount: options.skillPaths.length,
      missingSkillCount: options.missingSkillCount,
      extensionsEnabled: extensions.enableExtensions,
      interactive: extensions.interactive,
      nodeId: nodeConfig?.nodeId,
      resumed,
    },
    'pi.session_started'
  );

  const outputFormat = requestOptions?.outputFormat;
  const structuredTool = outputFormat
    ? modules.structuredOutputTool.createStructuredOutputTool(outputFormat.schema)
    : undefined;
  const { tools: customTools, suppressBuiltinTools } = piCustomTools(
    modules,
    cwd,
    requestOptions,
    options.filteredTools,
    options.builtinsSuppressed,
    toolSettings,
    structuredTool?.definition
  );

  // A caller that aborted (the idle watchdog, a cancel) has stopped reading, so a
  // session started now would run unobserved.
  if (requestOptions?.abortSignal?.aborted) throw new Error('Query aborted');
  const extensionTurn =
    resources.extensionPaths.length > 0
      ? beginPiExtensionTurn(resources.extensionPaths, nodeConfig?.nodeId)
      : undefined;
  try {
    const { session, uiBridge } = yield* modules.sessionSetup.openPiSession(modules.pi, {
      cwd,
      parsed,
      model: turn.model,
      modelRuntime: turn.modelRuntime,
      modelRegistry: turn.modelRegistry,
      sessionManager,
      settingsManager,
      resources,
      thinkingLevel: options.thinkingLevel,
      customTools,
      suppressBuiltinTools,
      resumed,
      extensions,
      extensionTurn,
    });
    structuredTool?.capFailedCalls(session);

    // Structured output (best-effort): the tool call cannot be forced, so the
    // prompt asks for it. When no valid call arrives, the bridge parses the
    // reply text instead, and the executor reasks or fails the node.
    const effectivePrompt = outputFormat
      ? modules.structuredOutputTool.augmentPromptForStructuredOutput(
          turn.prompt,
          outputFormat.schema
        )
      : turn.prompt;

    // Bridge callback-based events to the async generator contract.
    // bridgeSession owns dispose() and abort wiring. When `interactive`
    // is on, it also binds/unbinds the UI stub's emitter so extension
    // notifications land on the same queue as Pi events.
    try {
      yield* withResumedOutcome(
        modules.eventBridge.bridgeSession(
          session,
          effectivePrompt,
          requestOptions?.abortSignal,
          structuredTool?.output,
          uiBridge,
          extensionTurn
        ),
        resumedOutcome(resumeSessionId, !resumeFailed)
      );
      getLog().info({ piProvider: parsed.provider }, 'pi.prompt_completed');
    } catch (err) {
      getLog().error({ err, piProvider: parsed.provider }, 'pi.prompt_failed');
      throw err;
    }
  } finally {
    extensionTurn?.close();
  }
}

/** The node's config in Pi SDK terms; unresolvable parts become warnings. */
interface PiNodeOptions {
  thinkingLevel: ReturnType<PiTurnModules['optionsTranslator']['resolvePiThinkingLevel']>['level'];
  filteredTools: ReturnType<PiTurnModules['optionsTranslator']['resolvePiTools']>['tools'];
  builtinsSuppressed: boolean;
  systemPrompt: string | undefined;
  skillPaths: string[];
  missingSkillCount: number;
}

/**
 * Translate Archon nodeConfig to Pi SDK options. All the translations
 * below correspond to capability flags declared `true` in
 * PI_CAPABILITIES; nodeConfig fields that don't map cleanly still
 * trigger a dag-executor warning upstream.
 */
async function* translateNodeOptions(
  { optionsTranslator }: PiTurnModules,
  cwd: string,
  requestOptions: SendQueryOptions | undefined,
  toolSettings: PiToolSettings
): AsyncGenerator<MessageChunk, PiNodeOptions> {
  const nodeConfig = requestOptions?.nodeConfig;

  // thinkingLevel: Pi's native representation of Archon's `effort` field.
  const { level: thinkingLevel, warning: thinkingWarning } =
    optionsTranslator.resolvePiThinkingLevel(nodeConfig);
  if (thinkingWarning) {
    yield { type: 'warning', code: 'pi.thinking_level_ignored', message: thinkingWarning };
  }

  // tools: covers allowed_tools / denied_tools. `undefined` leaves Pi
  // defaults; an explicit empty array selects no built-in tools.
  // Separately supplied tools and user extension tools are outside this filter.
  // requestOptions.env (codebase-scoped env vars from .archon/config.yaml)
  // is injected into bash subprocesses via a BashSpawnHook, mirroring
  // Claude's options.env and Codex's constructor env.
  const {
    tools: filteredTools,
    unknownTools,
    builtinsSuppressed,
  } = optionsTranslator.resolvePiTools(cwd, nodeConfig, requestOptions?.env, toolSettings);
  if (unknownTools.length > 0) {
    yield {
      type: 'warning',
      code: 'pi.unknown_tools',
      message: `Pi ignored unknown tool names: ${unknownTools.join(', ')}. Pi's built-in tools: read, bash, edit, write, grep, find, ls.`,
    };
  }

  // A systemPrompt wins over `appendSystemPrompt`; either overrides Pi's default.
  const systemPrompt =
    requestOptions?.systemPrompt !== undefined
      ? systemPromptText(requestOptions.systemPrompt)
      : requestOptions?.appendSystemPrompt;

  // skills: Archon uses name references (e.g. `skills: [agent-browser]`).
  // Resolve each name against .agents/skills and .claude/skills (project
  // + user-global). Resolved paths go through Pi's additionalSkillPaths;
  // Pi's buildSystemPrompt appends their agentskills.io XML block to
  // the system prompt automatically, so the model sees them.
  const { paths: skillPaths, missing: missingSkills } = optionsTranslator.resolvePiSkills(
    cwd,
    nodeConfig?.skills
  );
  if (missingSkills.length > 0) {
    yield {
      type: 'warning',
      code: 'pi.skills_unresolved',
      message: `Pi could not resolve skill names: ${missingSkills.join(', ')}. Searched .agents/skills and .claude/skills (project + user-global). Each must be a directory containing SKILL.md.`,
    };
  }

  return {
    thinkingLevel,
    filteredTools,
    builtinsSuppressed,
    systemPrompt,
    skillPaths,
    missingSkillCount: missingSkills.length,
  };
}

/**
 * In-process tools (native tools such as attention, and the structured_output
 * tool) via Pi customTools, with whether Pi's own built-ins must be suppressed.
 *
 * A list Archon built to restrict the node or to hook the shell replaces Pi's set, so Pi is told
 * not to activate its own, and an unrestricted node that only adds a tool re-supplies the defaults
 * a session without customTools would start with. A shell overlay is registered over Pi's
 * definitions by name instead: Pi keeps building everything else — its `read` with
 * `images.autoResize`, and any tool an extension adds — and a shell activated later still gets
 * the deadline.
 */
function piCustomTools(
  { optionsTranslator, nativeTools }: PiTurnModules,
  cwd: string,
  requestOptions: SendQueryOptions | undefined,
  filteredTools: PiNodeOptions['filteredTools'],
  builtinsSuppressed: boolean,
  toolSettings: PiToolSettings,
  structuredOutputTool: ToolDefinition | undefined
): { tools: ToolDefinition[] | undefined; suppressBuiltinTools: boolean } {
  const declaredTools =
    requestOptions?.nativeTools && requestOptions.nativeTools.length > 0
      ? nativeTools.buildPiNativeToolDefinitions(requestOptions.nativeTools)
      : [];
  const addedTools = [...declaredTools, ...(structuredOutputTool ? [structuredOutputTool] : [])];
  const declaredNames = new Set(declaredTools.map(tool => tool.name));
  // A shell registered inactive only stands in for Pi's own on a later activation. A tool the node
  // declares under that name replaces Pi's anyway, so the inactive shell steps aside rather than
  // clash; a built-in the node selected still clashes below.
  const baseTools = (
    filteredTools ??
    (addedTools.length > 0
      ? optionsTranslator.buildDefaultPiTools(cwd, requestOptions?.env, toolSettings)
      : undefined)
  )?.filter(
    tool =>
      !('defaultActive' in tool && tool.defaultActive === false && declaredNames.has(tool.name))
  );
  // Pi resolves a call by name alone, so a declared tool that shares a name with a
  // built-in or the structured-output tool would silently run the wrong one.
  const takenNames = new Set(
    [...(baseTools ?? []), ...(structuredOutputTool ? [structuredOutputTool] : [])].map(
      tool => tool.name
    )
  );
  const clash = declaredTools.find(tool => takenNames.has(tool.name));
  if (clash) {
    throw new ClassifiedProviderError(
      'misconfigured',
      `Tool '${clash.name}' has the name of a tool Pi already offers this node. Rename the declared tool.`
    );
  }
  if (baseTools === undefined) return { tools: undefined, suppressBuiltinTools: false };
  // Nothing came from Pi's set when Archon built the replacement, so Pi must not activate its own.
  return {
    tools: [...baseTools, ...addedTools],
    suppressBuiltinTools: filteredTools === undefined || builtinsSuppressed,
  };
}

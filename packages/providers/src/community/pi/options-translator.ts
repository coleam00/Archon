import {
  createBashTool,
  createCodingTools,
  createEditTool,
  createFindTool,
  createGrepTool,
  createLocalBashOperations,
  createLocalPowerShellOperations,
  createLsTool,
  createPowerShellTool,
  createReadTool,
  createWriteTool,
  type BashOperations,
  type BashSpawnContext,
  type BashToolOptions,
  type AgentSession,
  type BashSpawnHook,
  type PowerShellToolOptions,
  type ReadToolOptions,
  type SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { delimiter } from 'node:path';
import { envPathKey } from '@archon/paths/env-path';
import type { ThinkingLevel } from '@earendil-works/pi-ai';

/**
 * Pi's exported `Tool` type is structurally `AgentTool<TSchema>` and isn't
 * re-exported at the package root. Pi 0.68+ removed the `codingTools`
 * aggregate in favor of a `createCodingTools(cwd, options)` factory, so we
 * derive the element type from the factory's return type — still
 * namespace-free, still satisfies TS's portable-type requirement.
 */
type PiTool = ReturnType<typeof createCodingTools>[number];

import type { NodeConfig } from '../../types';
import { clampEffort, type AssertNever } from '@archon/provider-contract';

// ─── Thinking level ────────────────────────────────────────────────────────

/**
 * Pi's `ThinkingLevel` spans the shared ladder through `max`; stronger rungs
 * clamp to `max`.
 *
 * `satisfies` alone would not have caught the omission this list previously
 * carried: it proves every element IS a `ThinkingLevel` (containment), not that
 * every `ThinkingLevel` appears (coverage). Missing `max` type-checked cleanly
 * while silently downgrading `effort: max` on every Pi model that supports it.
 * The coverage assertion below is the half `satisfies` cannot express.
 */
const PI_NATIVE_LEVELS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const satisfies readonly ThinkingLevel[];

/** Compile-time proof that PI_NATIVE_LEVELS covers Pi's whole vocabulary — a
 *  rung the SDK gains (or one dropped here) becomes a type error, not a silent
 *  downgrade. */
export type PiLevelsAreComplete = AssertNever<
  Exclude<ThinkingLevel, (typeof PI_NATIVE_LEVELS)[number]>
>;

function normalizeToThinkingLevel(v: unknown): ThinkingLevel | undefined {
  return clampEffort(v, PI_NATIVE_LEVELS);
}

export interface ResolvedThinkingLevel {
  /** ThinkingLevel to pass to Pi, or undefined for Pi's default (implicit off) */
  level: ThinkingLevel | undefined;
  /** Human-readable warning to surface as a system chunk, if the input shape wasn't usable */
  warning?: string;
}

/**
 * Resolve Archon's `effort` field to Pi's SDK-native `ThinkingLevel`.
 */
export function resolvePiThinkingLevel(nodeConfig?: NodeConfig): ResolvedThinkingLevel {
  if (!nodeConfig) return { level: undefined };

  const effortLevel = normalizeToThinkingLevel(nodeConfig.effort);
  if (effortLevel) return { level: effortLevel };

  if (nodeConfig.effort !== undefined) {
    return {
      level: undefined,
      warning: `Pi ignored invalid effort '${nodeConfig.effort}'.`,
    };
  }

  return { level: undefined };
}

// ─── Tool restrictions ─────────────────────────────────────────────────────

/** Pi's seven built-in coding tools. */
const PI_TOOL_NAMES = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'] as const;
export type PiToolName = (typeof PI_TOOL_NAMES)[number];

/**
 * Every built-in Pi can activate from its `defaultTools` setting. `powershell`
 * is rebuilt with the user's defaults but stays outside `allowed_tools`.
 */
const PI_BUILTIN_TOOL_NAMES = [...PI_TOOL_NAMES, 'powershell'] as const;
type PiBuiltinToolName = (typeof PI_BUILTIN_TOOL_NAMES)[number];

/**
 * Build a Pi `spawnHook` that merges managed env vars into every bash or
 * PowerShell subprocess. Matches Claude/Codex precedence: caller-provided env keys
 * override Pi's inherited baseline. A caller PATH (the run's `gh` shim) goes
 * first, but Pi's baseline entries stay after it: Pi prepends its own bin dir,
 * and replacing PATH outright would hide the tools Pi installed there.
 * Returns undefined when `env` is empty so bash spawns without an unnecessary
 * hook allocation.
 */
function buildBashSpawnHook(env: Record<string, string> | undefined): BashSpawnHook | undefined {
  if (!env || Object.keys(env).length === 0) return undefined;
  return (context: BashSpawnContext): BashSpawnContext => {
    const merged = { ...context.env, ...env };
    // Pi's env copies process.env, which on Windows can spell the key `Path`: merge
    // under Pi's key and drop a differently cased caller key, so the child gets one.
    const baseKey = envPathKey(context.env);
    const callerKey = envPathKey(env);
    const basePath = context.env[baseKey];
    const callerPath = env[callerKey];
    if (callerPath !== undefined) {
      if (callerKey !== baseKey) delete merged[callerKey];
      // A baseline's empty entries stay: on POSIX one means the working directory.
      const callerEntries = callerPath.split(delimiter);
      merged[baseKey] = basePath
        ? [
            ...callerEntries,
            ...basePath.split(delimiter).filter(entry => !callerEntries.includes(entry)),
          ].join(delimiter)
        : callerPath;
    }
    return { ...context, env: merged };
  };
}

/**
 * The getters of Pi's own settings that Pi reads when it builds its tools (`AgentSession`'s
 * `_buildRuntime`): a tool Archon builds instead of Pi has to read the same ones, or a setting the
 * operator made in Pi's `settings.json` is lost on that node. Pi does not export that mapping, so
 * `piSettingsToolOptions` restates it, and the tests run each setting through a real tool.
 */
export type PiToolSettingsSource = Pick<
  SettingsManager,
  'getDefaultTools' | 'getShellPath' | 'getShellCommandPrefix' | 'getImageAutoResize'
>;

/**
 * What Archon supplies to Pi's tools beyond the run's env: Pi's own settings, and an optional
 * default deadline for its shells.
 *
 * `timeoutMs` is a default, not a cap: a command that names its own `timeout` keeps it, so an
 * agent that knows it needs longer still can.
 */
export interface PiToolSettings {
  /** Pi's settings for this session; unset is Pi's defaults. */
  settings?: PiToolSettingsSource;
  /** A deadline, in ms, for a shell command that names none. Unset leaves Pi's behaviour. */
  timeoutMs?: number;
}

/**
 * The tool options Pi derives from its settings when it builds its own tools, read once.
 *
 * `shellPath` reaches only the operations Pi builds itself, so a bash tool Archon supplies
 * operations to has to carry the path in them or it spawns the default shell.
 */
function piSettingsToolOptions(settings: PiToolSettingsSource | undefined): {
  shellPath: string | undefined;
  commandPrefix: BashToolOptions['commandPrefix'];
  autoResizeImages: ReadToolOptions['autoResizeImages'];
} {
  return {
    shellPath: settings?.getShellPath(),
    commandPrefix: settings?.getShellCommandPrefix(),
    autoResizeImages: settings?.getImageAutoResize(),
  };
}

/**
 * `inner`, with a command that names no timeout of its own given `timeoutMs`. The tool argument
 * and `BashOperations.exec` both count seconds, so the millisecond setting converts here.
 */
function withDefaultTimeout(inner: BashOperations, timeoutMs: number | undefined): BashOperations {
  if (timeoutMs === undefined) return inner;
  return {
    exec: (command, cwd, options) =>
      inner.exec(command, cwd, { ...options, timeout: options.timeout ?? timeoutMs / 1000 }),
  };
}

/** What to pass Pi's bash tool, or `undefined` to leave the tool entirely to Pi. */
function bashToolOptions(
  spawnHook: BashSpawnHook | undefined,
  { settings, timeoutMs }: PiToolSettings
): BashToolOptions | undefined {
  const { shellPath, commandPrefix } = piSettingsToolOptions(settings);
  const operations =
    shellPath === undefined && timeoutMs === undefined
      ? undefined
      : withDefaultTimeout(
          createLocalBashOperations(shellPath === undefined ? {} : { shellPath }),
          timeoutMs
        );
  const options: BashToolOptions = {
    ...(spawnHook === undefined ? {} : { spawnHook }),
    ...(commandPrefix === undefined ? {} : { commandPrefix }),
    ...(operations === undefined ? {} : { operations }),
  };
  return Object.keys(options).length === 0 ? undefined : options;
}

function powerShellToolOptions(
  spawnHook: BashSpawnHook | undefined,
  { timeoutMs }: PiToolSettings
): PowerShellToolOptions | undefined {
  // Pi's PowerShell tool takes no `shellPath`: it always runs Windows PowerShell locally.
  const options: PowerShellToolOptions = {
    ...(spawnHook === undefined ? {} : { spawnHook }),
    ...(timeoutMs === undefined
      ? {}
      : { operations: withDefaultTimeout(createLocalPowerShellOperations(), timeoutMs) }),
  };
  return Object.keys(options).length === 0 ? undefined : options;
}

/** Map a normalized (lowercase) Pi tool name to its Pi-internal factory. */
function buildPiTool(
  name: PiBuiltinToolName,
  cwd: string,
  spawnHook: BashSpawnHook | undefined,
  toolSettings: PiToolSettings
): PiTool {
  switch (name) {
    case 'read': {
      const { autoResizeImages } = piSettingsToolOptions(toolSettings.settings);
      return createReadTool(cwd, autoResizeImages === undefined ? {} : { autoResizeImages });
    }
    case 'bash': {
      const options = bashToolOptions(spawnHook, toolSettings);
      return options === undefined ? createBashTool(cwd) : createBashTool(cwd, options);
    }
    case 'edit':
      return createEditTool(cwd);
    case 'write':
      return createWriteTool(cwd);
    case 'grep':
      return createGrepTool(cwd);
    case 'find':
      return createFindTool(cwd);
    case 'ls':
      return createLsTool(cwd);
    case 'powershell': {
      const options = powerShellToolOptions(spawnHook, toolSettings);
      return options === undefined ? createPowerShellTool(cwd) : createPowerShellTool(cwd, options);
    }
  }
}

/** The two shell tools, which are what the run's env and the deadline reach. */
const PI_SHELL_TOOL_NAMES = ['bash', 'powershell'] as const satisfies readonly PiBuiltinToolName[];

/**
 * The shells a node did not select, built with the run's env and the deadline and registered
 * inactive over Pi's own definitions.
 *
 * Pi registers every built-in whatever a node selects, and an extension or `setActiveTools` can
 * activate one later; without these, a shell activated after startup is Pi's stock tool, with
 * neither the deadline nor the env. Registering one changes what a later activation reaches, not
 * what the node starts with. With neither to carry, Pi's stock shells are already right.
 */
function lateShellTools(
  cwd: string,
  selected: readonly string[],
  spawnHook: BashSpawnHook | undefined,
  toolSettings: PiToolSettings
): PiTool[] {
  if (spawnHook === undefined && toolSettings.timeoutMs === undefined) return [];
  return PI_SHELL_TOOL_NAMES.filter(name => !selected.includes(name)).map(name =>
    Object.assign(buildPiTool(name, cwd, spawnHook, toolSettings), { defaultActive: false })
  );
}

export interface ResolvedTools {
  /**
   * The built-in tools payload, or `undefined` to leave Pi's defaults in place.
   * An empty array selects no built-in tools; separately supplied Archon tools
   * and user extension tools are outside this filter.
   */
  tools: PiTool[] | undefined;
  /** Unknown tool names in allowed_tools / denied_tools (e.g. Claude-specific like WebFetch). */
  unknownTools: string[];
  /**
   * Whether `tools` replaces Pi's built-in set, so Pi must be told not to activate its own. A
   * deadline alone registers the two shells over Pi's set instead, so Pi keeps building the rest.
   */
  builtinsSuppressed: boolean;
}

/** Pi's default coding-tool set (mirrors `codingTools` export: read/bash/edit/write). */
const PI_DEFAULT_TOOL_NAMES = [
  'read',
  'bash',
  'edit',
  'write',
] as const satisfies readonly PiToolName[];

function isPiBuiltinToolName(name: string): name is PiBuiltinToolName {
  return (PI_BUILTIN_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * The built-ins Pi activates itself when nothing replaces its set: its `defaultTools` setting, or
 * its default four. Other names in the setting are extension tools.
 */
export function piDefaultBuiltinNames(
  settings: PiToolSettingsSource | undefined
): PiBuiltinToolName[] {
  return (settings?.getDefaultTools() ?? PI_DEFAULT_TOOL_NAMES).filter(isPiBuiltinToolName);
}

/**
 * The default tools of a fresh Pi session, rebuilt with managed-env injection:
 * the user's `defaultTools` setting (`SettingsManager.getDefaultTools()`), or
 * Pi's default four when no settings layer sets it. Setting `customTools`
 * forces `noTools: 'builtin'`, so an unrestricted node that adds a tool or an
 * env-aware bash must re-supply its built-in defaults. Other names in the setting are
 * extension tools, which activate on registration without being re-supplied.
 */
export function buildDefaultPiTools(
  cwd: string,
  env: Record<string, string> | undefined,
  toolSettings: PiToolSettings = {}
): PiTool[] {
  const spawnHook = buildBashSpawnHook(env);
  const names = piDefaultBuiltinNames(toolSettings.settings);
  return [
    ...names.map(name => buildPiTool(name, cwd, spawnHook, toolSettings)),
    ...lateShellTools(cwd, names, spawnHook, toolSettings),
  ];
}

/**
 * The tools a fresh Pi session with no tool options starts with: the
 * `defaultTools` setting (or Pi's default four) plus every extension tool that
 * activates on registration. Mirrors `AgentSession`'s initial loadout so a
 * reopened session can be reset to it; Pi 1.3+ otherwise restores the loadout
 * its transcript records. Pi's own built-in tools carry the `builtin:<name>`
 * source path; Archon loads no built-in extensions, so nothing else does.
 */
export function freshPiToolNames(
  session: Pick<AgentSession, 'getAllTools' | 'getToolDefinition'>,
  defaultToolNames: readonly string[] | undefined
): string[] {
  const extensionTools = session
    .getAllTools()
    .filter(
      tool =>
        tool.sourceInfo.path !== `builtin:${tool.name}` &&
        (tool.exposure === 'direct' || tool.exposure === 'model-only') &&
        session.getToolDefinition(tool.name)?.defaultActive !== false
    )
    .map(tool => tool.name);
  return [...(defaultToolNames ?? PI_DEFAULT_TOOL_NAMES), ...extensionTools];
}

/**
 * Filter Pi's built-in tool set against Archon's `allowed_tools` /
 * `denied_tools` node config, with managed env injected into any bash tool.
 *
 * Semantics:
 *   - neither allow/deny set, no env, no shell deadline → return undefined (Pi's default tools)
 *   - neither allow/deny set, shell deadline only → return the two shells, inactive, to register
 *     over Pi's own definitions (see `lateShellTools`), so Pi keeps building the rest
 *   - neither allow/deny set, but env present → return the session's default tools (see
 *     `buildDefaultPiTools`), because the bash tool Archon builds has to carry the env
 *   - allowed_tools: [] → return [] (no selected built-in tools)
 *   - allowed_tools: [X, Y] → only supported built-ins X, Y (normalized to lowercase)
 *   - denied_tools subtracts from allowed_tools (or full set if allowed_tools absent)
 *   - tool names not in PI_TOOL_NAMES are dropped from this payload but reported
 *     via `unknownTools` so the caller can surface a warning.
 *   - with env or a deadline, any shell not selected is added inactive (see `lateShellTools`),
 *     so a shell activated later carries them too
 *
 * The `env` parameter is the caller's `requestOptions.env` merged with any
 * relevant defaults; when non-empty, it is injected into every bash spawn via
 * a `BashSpawnHook`, matching Claude's `options.env` and Codex's constructor
 * `env` behavior so codebase-scoped env vars reach tool subprocesses.
 *
 * `toolSettings` carries Pi's own settings and the optional deadline. Pi applies
 * its own settings when it builds the tools, but its bash tool is pre-constructed with no timeout,
 * so a deadline reaches only a tool Archon supplies — and supplying that tool over Pi's own, rather
 * than in place of the whole set, is what keeps Pi's settings and any extension tool in play.
 */
export function resolvePiTools(
  cwd: string,
  nodeConfig?: NodeConfig,
  env?: Record<string, string>,
  toolSettings: PiToolSettings = {}
): ResolvedTools {
  const allowed = nodeConfig?.allowed_tools;
  const denied = nodeConfig?.denied_tools;
  const spawnHook = buildBashSpawnHook(env);

  if (allowed === undefined && denied === undefined) {
    // No restrictions. Leave Pi's own set in place unless there is something to supply: the run's
    // env needs a bash tool Archon builds, while a deadline alone is an override of two shells.
    if (!spawnHook) {
      if (toolSettings.timeoutMs === undefined)
        return { tools: undefined, unknownTools: [], builtinsSuppressed: false };
      return {
        tools: lateShellTools(cwd, [], undefined, toolSettings),
        unknownTools: [],
        builtinsSuppressed: false,
      };
    }
    return {
      tools: buildDefaultPiTools(cwd, env, toolSettings),
      unknownTools: [],
      builtinsSuppressed: true,
    };
  }

  const knownSet = new Set<PiToolName>(PI_TOOL_NAMES);
  const unknownTools: string[] = [];

  function classify(name: string): PiToolName | undefined {
    const lower = name.toLowerCase();
    if (knownSet.has(lower as PiToolName)) return lower as PiToolName;
    unknownTools.push(name);
    return undefined;
  }

  let selected: PiToolName[];
  if (allowed !== undefined) {
    selected = allowed.map(classify).filter((n): n is PiToolName => n !== undefined);
  } else {
    selected = [...PI_TOOL_NAMES];
  }

  if (denied !== undefined) {
    const deniedSet = new Set<PiToolName>();
    for (const raw of denied) {
      const norm = classify(raw);
      if (norm) deniedSet.add(norm);
    }
    selected = selected.filter(n => !deniedSet.has(n));
  }

  // Dedupe by name (handles allowed_tools: ['read', 'read'])
  const seen = new Set<PiToolName>();
  const unique = selected.filter(n => {
    if (seen.has(n)) return false;
    seen.add(n);
    return true;
  });

  return {
    tools: [
      ...unique.map(n => buildPiTool(n, cwd, spawnHook, toolSettings)),
      ...lateShellTools(cwd, unique, spawnHook, toolSettings),
    ],
    unknownTools,
    builtinsSuppressed: true,
  };
}

// ─── Skills ────────────────────────────────────────────────────────────────

// Skill resolution is shared across providers. Re-export `resolvePiSkills` as
// an alias of the shared `resolveSkillDirectories` so existing Pi callers and
// tests keep their import path stable.
export { resolveSkillDirectories as resolvePiSkills } from '@archon/paths/skills';
export type { ResolvedSkills } from '@archon/paths/skills';

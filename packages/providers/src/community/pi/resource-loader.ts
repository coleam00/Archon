import { DefaultResourceLoader, getAgentDir } from '@earendil-works/pi-coding-agent';
import { abortRace } from '../../shared/abort-race';

/**
 * In pi-coding-agent <= 0.67.x, DefaultResourceLoader and PackageManager
 * fell back to `getAgentDir()` when `options.agentDir` was undefined. In
 * 0.71.x+, that fallback was removed — callers MUST pass an agentDir or
 * any `join(agentDir, ...)` call throws `TypeError: paths[0] must be of
 * type string, got undefined`. This is the symptom that originally pinned
 * Archon to pi-ai ^0.67.5.
 *
 * Call Pi's own `getAgentDir()` so we honor `PI_CODING_AGENT_DIR` (and any
 * future env-var overrides Pi adds) instead of hardcoding `~/.pi/agent`.
 * This matches the exact behavior of the pre-0.71 fallback.
 */

export interface PiResourceLoaderOptions {
  /**
   * Override Pi's system prompt entirely. When omitted, Pi uses its default.
   * Forwarded to `DefaultResourceLoader({ systemPrompt })`. Pi still appends
   * the context files it discovers through its native project and user rules.
   */
  systemPrompt?: string;

  /**
   * Absolute paths to specific skill directories (each containing a SKILL.md)
   * that Pi should load in addition to its default discovery. Works even with
   * `noSkills: true` — Pi's loader merges additional paths regardless, per
   * its internal logic in `DefaultResourceLoader.updateSkillsFromPaths`.
   *
   * Used by the Pi provider to thread Archon's name-based `skills:` node
   * config through to Pi after resolution — see `resolvePiSkills`.
   */
  additionalSkillPaths?: string[];

  /**
   * Opt-in to Pi's extension discovery. When true, `noExtensions` flips to
   * false and Pi loads:
   *   - `~/.pi/agent/extensions/*.ts` (global, operator-installed)
   *   - packages listed in `~/.pi/agent/settings.json` (from `pi install`)
   *   - `<cwd>/.pi/extensions/*.ts` (project-local — REPO-CONTROLLED, risky)
   *   - packages listed in `<cwd>/.pi/settings.json`
   *
   * This is the switch that opens up the community package ecosystem
   * (https://shittycodingagent.ai/packages) — ~540 npm packages registering
   * custom tools and lifecycle hooks via `pi.registerTool()` / `pi.on()`.
   * Tools and hooks work fully in programmatic sessions; TUI-only features
   * (renderers, keybindings, slash commands) silently no-op. Extensions that
   * gate on `ctx.hasUI` additionally need `interactive: true` — see
   * `PiProviderDefaults.interactive`.
   *
   * Trust boundary: enabling this loads arbitrary JS code with the OS
   * permissions of the user Archon runs as. Only flip this on when the operator trusts both
   * globally-installed extensions AND whatever `.pi/` the workflow's target
   * repo happens to contain.
   *
   * @default false
   */
  enableExtensions?: boolean;
}

/**
 * Build the ResourceLoader Archon supplies to Pi. Archon owns explicit skill,
 * prompt-template, and theme delivery, but leaves context-file discovery to
 * Pi. Pi therefore applies its native defaults, including user and project
 * `AGENTS.md` / `CLAUDE.md` files, without an Archon-specific toggle.
 *
 * When `enableExtensions: true`, the `noExtensions` gate is lifted so Pi
 * discovers and loads tools + hooks from the community ecosystem (see
 * `PiResourceLoaderOptions.enableExtensions`). Skills and prompts/themes
 * remain suppressed even when extensions are enabled — skills are still
 * driven by Archon's explicit `additionalSkillPaths` plumbing.
 *
 * Implementation note: we delegate to `DefaultResourceLoader` with the
 * relevant `no*` flags set, rather than implementing `ResourceLoader`
 * ourselves. The interface's `getExtensions()` returns a `LoadExtensionsResult`
 * requiring a real `ExtensionRuntime`, which we can't meaningfully stub.
 * DefaultResourceLoader honors the flags and returns empty-but-valid results.
 */
export function createPiResourceLoader(
  cwd: string,
  options: PiResourceLoaderOptions = {}
): DefaultResourceLoader {
  return new DefaultResourceLoader({
    cwd,
    // Required since pi-coding-agent 0.71 dropped the implicit fallback.
    // Calling Pi's own `getAgentDir()` honors `PI_CODING_AGENT_DIR` and
    // matches the behavior of the pre-0.71 default exactly.
    agentDir: getAgentDir(),
    noExtensions: options.enableExtensions !== true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
    ...(options.additionalSkillPaths && options.additionalSkillPaths.length > 0
      ? { additionalSkillPaths: options.additionalSkillPaths }
      : {}),
  });
}

/**
 * Load the extensions Pi configures, once, for this process's turn. `reload()` fills
 * `getExtensions()`, which `createAgentSession` reads to build its extension runner. An
 * extension that cannot load fails the turn; an abort ends the wait with the signal's reason.
 */
export async function loadPiExtensions(
  cwd: string,
  options: Pick<PiResourceLoaderOptions, 'systemPrompt' | 'additionalSkillPaths'>,
  signal: AbortSignal | undefined
): Promise<DefaultResourceLoader> {
  signal?.throwIfAborted();
  const loader = createPiResourceLoader(cwd, { ...options, enableExtensions: true });
  const loading = loader.reload().catch((error: unknown) => {
    throw extensionLoadError(error instanceof Error ? error.message : String(error), error);
  });
  const race = signal && abortRace(signal);
  try {
    await (race ? Promise.race([race.aborted, loading]) : loading);
  } finally {
    race?.release();
  }
  // Pi also lists tool and flag name clashes in `errors` and keeps both extensions loaded,
  // so an extension failed only when its path is not among the loaded ones.
  const { extensions, errors } = loader.getExtensions();
  const loaded = new Set(extensions.map(extension => extension.path));
  const failed = errors.filter(({ path }) => !loaded.has(path));
  if (failed.length > 0) {
    throw extensionLoadError(failed.map(({ path, error }) => `${path}: ${error}`).join('; '));
  }
  return loader;
}

/**
 * What to do comes before the cause, because chat shows only the start of a long text.
 * Unclassified: Archon cannot tell a broken file from one whose own network call failed.
 */
function extensionLoadError(detail: string, cause?: unknown): Error {
  return new Error(
    'Pi extension load failed. Check the extensions in ~/.pi/agent/extensions/ ' +
      "(and the repo's .pi/), or set `assistants.pi.enableExtensions: false` to run without them. " +
      `Cause: ${detail}`,
    { cause }
  );
}

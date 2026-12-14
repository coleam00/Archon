// Not './home-paths': that loads the logger, and the CWD env strip imports this module
// at boot, before the logger may read LOG_LEVEL (see home-input-keys.ts).
import { ARCHON_HOME_INPUT_KEYS } from './home-input-keys';

/**
 * Environment inputs that determine the install key and Archon home: the home inputs
 * plus TOKEN_ENCRYPTION_KEY, which with the home decides the install key.
 */
export const DETACHED_INSTALL_CONTEXT_KEYS = [
  'TOKEN_ENCRYPTION_KEY',
  ...ARCHON_HOME_INPUT_KEYS,
] as const;

export type DetachedInstallContextKey = (typeof DETACHED_INSTALL_CONTEXT_KEYS)[number];
export type DetachedInstallContext = Record<DetachedInstallContextKey, string>;

/** Capture presence and absence before a detached child changes cwd or loads env files. */
export function captureDetachedInstallContext(
  env: NodeJS.ProcessEnv = process.env
): DetachedInstallContext {
  // Every key is assigned below, so the partial is complete when returned.
  const context: Partial<DetachedInstallContext> = {};
  for (const key of DETACHED_INSTALL_CONTEXT_KEYS) context[key] = env[key] ?? '';
  return context as DetachedInstallContext;
}

/** Restore the semantic snapshot; empty wire sentinels become absent variables again. */
export function restoreDetachedInstallContext(
  context: DetachedInstallContext,
  env: NodeJS.ProcessEnv = process.env
): void {
  for (const key of DETACHED_INSTALL_CONTEXT_KEYS) {
    const value = context[key];
    if (value === '') Reflect.deleteProperty(env, key);
    else env[key] = value;
  }
}

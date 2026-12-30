/**
 * Returns the current process UID, or undefined on platforms that don't support it.
 */
export function getProcessUid(): number | undefined {
  return typeof process.getuid === 'function' ? process.getuid() : undefined;
}

/**
 * Why a turn cannot run as this user, or undefined when it can. Every turn bypasses permission
 * prompts, which Claude Code refuses as root unless IS_SANDBOX=1 says it is contained.
 */
export function rootRefusal(): string | undefined {
  if (getProcessUid() !== 0 || process.env.IS_SANDBOX === '1') return undefined;
  return (
    'Archon runs as root, and Claude Code refuses to work without permission prompts as root; ' +
    'run Archon as another user, or set IS_SANDBOX=1 only where the container or VM is itself the sandbox.'
  );
}

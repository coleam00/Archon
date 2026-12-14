/** Who may talk to Archon on one platform, read once from an allowlist environment value. */
export interface Allowlist {
  /** Set but naming no id, such as " , ": everyone is refused, and the caller says so once. */
  readonly misconfigured: boolean;
  allows(id: string | undefined): boolean;
}

/**
 * Only an unset or blank value is open. Any other value admits exactly the ids it names,
 * so one that names none refuses everyone rather than reading as open. `normalize` maps
 * listed ids and senders to one form, such as lowercase for GitHub logins.
 */
export function parseAllowlist(
  value: string | undefined,
  normalize: (id: string) => string = id => id
): Allowlist {
  if (!value?.trim()) return { misconfigured: false, allows: () => true };
  const ids = new Set(
    value
      .split(',')
      .map(id => normalize(id.trim()))
      .filter(Boolean)
  );
  return {
    misconfigured: ids.size === 0,
    // Only configured entries are trimmed; a sender matches exactly as the platform sent it.
    allows: id => id !== undefined && ids.has(normalize(id)),
  };
}

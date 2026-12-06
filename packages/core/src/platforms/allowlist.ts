/**
 * Who may drive Archon from one chat platform.
 *
 * `open` exists only when the allowlist variable is unset or blank. A set variable never means
 * open: it lists at least one valid id or `readChatAllowlist` throws. That is why this is a union
 * and not an id list whose emptiness means open — a mistyped list used to parse to empty and
 * admit everyone.
 */
export type ChatAllowlist =
  | { readonly kind: 'open' }
  | { readonly kind: 'restricted'; readonly ids: ReadonlySet<string> };

/**
 * Read a comma-separated chat allowlist from `envVar`. Each platform passes its own id check;
 * without one any non-empty entry is an id. Throws, naming the variable and the entry, when a set
 * variable holds an invalid entry or no id at all, so a bad allowlist stops startup.
 */
export function readChatAllowlist(
  envVar: string,
  isValidId: (id: string) => boolean = (): boolean => true,
  env: NodeJS.ProcessEnv = process.env
): ChatAllowlist {
  const value = env[envVar];
  if (value === undefined || value.trim() === '') return { kind: 'open' };
  const entries = value
    .split(',')
    .map(id => id.trim())
    .filter(id => id !== '');
  const invalid = entries.find(id => !isValidId(id));
  if (invalid !== undefined) {
    throw new Error(
      `${envVar} lists "${invalid}", which is not a valid user id. List the platform's user ids, or unset ${envVar} to allow everyone.`
    );
  }
  if (entries.length === 0) {
    throw new Error(
      `${envVar} is set but lists no user id. List the user ids allowed to use Archon, or unset ${envVar} to allow everyone.`
    );
  }
  return { kind: 'restricted', ids: new Set(entries) };
}

export function isChatSenderAllowed(allowlist: ChatAllowlist, id: string | undefined): boolean {
  if (allowlist.kind === 'open') return true;
  return id !== undefined && allowlist.ids.has(id.trim());
}

/** A PowerShell string literal: single quotes, in which only `'` needs escaping. */
export const powershellString = (text: string): string => `'${text.replaceAll("'", "''")}'`;

/** `text` in the single quotes of a POSIX shell, in which only `'` needs escaping. */
export const shellQuote = (text: string): string => `'${text.replaceAll("'", String.raw`'\''`)}'`;

/**
 * `text` as one word of a command an operator copies into their shell: the one rule every
 * command Archon prints for an operator to run goes through. The shell is the one the
 * platform's docs name: sh on POSIX, PowerShell on Windows.
 *
 * - POSIX: bare when it needs no quoting, single-quoted otherwise.
 * - Windows: bare when it needs no quoting, a PowerShell single-quoted literal otherwise. The
 *   literal keeps `$` and the backtick from expanding, which double quotes would not. The bare
 *   set leaves out the comma (an array in PowerShell) and a leading `@` (splatting).
 */
export const shellWord = (text: string, platform: NodeJS.Platform = process.platform): string => {
  if (platform === 'win32')
    return /^[A-Za-z0-9_+=:.\\/-][A-Za-z0-9_@+=:.\\/-]*$/.test(text)
      ? text
      : powershellString(text);
  return /^[\w@%+=:,./-]+$/u.test(text) ? text : shellQuote(text);
};

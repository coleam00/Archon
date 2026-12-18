/**
 * `text` as one word of a command an operator copies into their shell, quoted for the shell
 * of `platform`.
 *
 * - POSIX: bare when it needs no quoting, single-quoted otherwise.
 * - Windows: bare when cmd and PowerShell both read it literally, double-quoted otherwise. The
 *   bare set leaves out the comma (a PowerShell array), `@` (PowerShell splatting), `%`, `$`
 *   and the backtick (expanded), and the rest of what either shell treats specially. Double
 *   quotes keep a space in one word but do not stop cmd expanding `%` or PowerShell expanding
 *   `$` and the backtick, a `"` inside is not escaped, and a trailing backslash escapes the
 *   closing quote under the MSVCRT argv rules. A Windows path cannot hold `"`, and a resolved
 *   file path does not end in a backslash.
 */
export const shellWord = (text: string, platform: NodeJS.Platform = process.platform): string => {
  if (platform === 'win32') return /^[A-Za-z0-9_.:\\/+=-]+$/.test(text) ? text : `"${text}"`;
  return /^[\w@%+=:,./-]+$/u.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
};

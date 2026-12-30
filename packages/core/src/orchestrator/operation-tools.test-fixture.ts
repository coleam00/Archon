/**
 * What counts as CLI text where a model reads it, through a chat tool or MCP: a flag, a placeholder,
 * an exit code or an `archon` command. Tool descriptions take none of it. A refusal message names
 * the input key, never its flag, and may keep a CLI spelling labelled as one, `(on the CLI: ...)`,
 * so the CLI still tells a CLI user what to type.
 */
export const CLI_TEXT = /--[a-z]|<[a-z-]+>|\bexit \d|\barchon [a-z]/;

export function offSurfaceCliText(text: string): boolean {
  return CLI_TEXT.test(text.replace(/\(on the CLI: [^)]*\)/g, ''));
}

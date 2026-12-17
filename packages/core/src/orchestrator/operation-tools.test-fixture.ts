/**
 * What counts as CLI text where a model reads it, through a chat tool or MCP: a flag, a placeholder,
 * an exit code or an `archon` command. Tool descriptions take none of it. A refusal message may
 * keep a flag after the input key it names, `item (--item)`, and a CLI spelling labelled as one,
 * `(on the CLI: ...)`, so the CLI still tells a CLI user what to type.
 */
export const CLI_TEXT = /--[a-z]|<[a-z-]+>|\bexit \d|\barchon [a-z]/;

export function offSurfaceCliText(text: string): boolean {
  return CLI_TEXT.test(
    text.replace(/\(on the CLI: [^)]*\)/g, '').replace(/\(--[a-z][a-z-]*\)/g, '')
  );
}

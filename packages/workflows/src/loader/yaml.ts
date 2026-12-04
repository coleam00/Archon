import { LineCounter, parseDocument } from 'yaml';

/**
 * Parse workflow YAML with Bun's parser. Every reader of a workflow file goes through here.
 * CRLF is normalized first: Bun keeps the line break of a multi-line quoted scalar in a CRLF
 * file where the YAML spec (and LF input) folds it to a space.
 */
export function parseYaml(content: string): unknown {
  return Bun.YAML.parse(content.replaceAll('\r\n', '\n'));
}

export function locateYamlError(
  content: string
): { line: number; col: number; reason: string; sourceLine: string } | undefined {
  // Normalized as parseYaml does, so positions match the text Bun saw.
  const normalized = content.replaceAll('\r\n', '\n');
  const lineCounter = new LineCounter();
  const first = parseDocument(normalized, { prettyErrors: false, lineCounter }).errors[0];
  if (first === undefined) return undefined;
  const { line, col } = lineCounter.linePos(first.pos[0]);
  return {
    line,
    col,
    reason: first.message,
    sourceLine: normalized.split('\n')[line - 1] ?? '',
  };
}

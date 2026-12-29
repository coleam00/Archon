import { isScalar, LineCounter, parseDocument } from 'yaml';

/**
 * Parse workflow YAML with Bun's parser. Every reader of a workflow file goes through here.
 * CRLF is normalized first: Bun keeps the line break of a multi-line quoted scalar in a CRLF
 * file where the YAML spec (and LF input) folds it to a space.
 */
export function parseYaml(content: string): unknown {
  return Bun.YAML.parse(content.replaceAll('\r\n', '\n'));
}

/**
 * Looks up the text of a number `parseYaml` read in `content`, by its path of keys: parsing
 * turned `1.10` into 1.1. Undefined when the text at that path is not certain to be what
 * `parseYaml` read: an alias or a merged key has no text of its own, and in a file with an
 * error, such as a duplicated key, the two parsers can pick different values. The file is
 * parsed on the first lookup only.
 */
export function numberAsWritten(
  content: string
): (...path: readonly string[]) => string | undefined {
  let document: ReturnType<typeof parseDocument> | undefined;
  return (...path) => {
    document ??= parseDocument(content.replaceAll('\r\n', '\n'));
    if (document.errors.length > 0) return undefined;
    const node = document.getIn(path, true);
    return isScalar(node) ? node.source : undefined;
  };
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

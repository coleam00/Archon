/**
 * What `$INPUTS.<name>` means in executable text, the same for a workflow run directly and
 * one that is included. An input's text never enters the source (#2115). Where bash expands
 * variables, the reference becomes a read of the input's environment variable. In a script,
 * and where bash expands nothing, it is refused.
 */
import type { ExecInputSource } from './exec-input-validation';
import { INPUTS_REF, INPUT_REF_SOURCE, templateToken, type TemplateToken } from './output-ref';
import { inputEnvKey } from './schemas';
import { scanShellDollars } from './shell-scan';

export interface ExecInputReference {
  readonly name: string;
  readonly offset: number;
  /** False where the reference cannot get its value, so the body is refused. */
  readonly delivered: boolean;
}

/**
 * The `$INPUTS.<name>` references of an executable body, in order. In a shell comment, or
 * written `\$INPUTS.<name>`, the text is not one. A script's own comments and strings are
 * not told apart from its code.
 */
export function execInputReferences({
  text,
  runtime,
}: Pick<ExecInputSource, 'text' | 'runtime'>): readonly ExecInputReference[] {
  const matches = [...text.matchAll(INPUTS_REF)];
  if (matches.length === 0) return [];
  const dollars = runtime === 'sh' ? scanShellDollars(text) : undefined;
  return matches.flatMap(({ index: offset, 1: name = '' }) => {
    const context = dollars?.get(offset)?.context;
    if (context === 'escaped' || context === 'comment') return [];
    return [{ name, offset, delivered: context === 'expands' }];
  });
}

/**
 * Renders the references bash can deliver. `${V+"$V"}` gives the exact value, as one word,
 * both bare and inside the author's double quotes, where `"${V}"` would close them.
 */
export function shellInputRefToken(template: string): TemplateToken {
  const delivered = new Set(
    execInputReferences({ text: template, runtime: 'sh' })
      .filter(reference => reference.delivered)
      .map(reference => reference.offset)
  );
  return templateToken(INPUT_REF_SOURCE, match => {
    if (!delivered.has(match.index)) return undefined;
    const key = inputEnvKey(match[1]);
    return `\${${key}+"$${key}"}`;
  });
}

/** One message for each reference in `source` that cannot get its value. */
export function refusedInputReferences(nodeId: string, source: ExecInputSource): string[] {
  return execInputReferences(source)
    .filter(reference => !reference.delivered)
    .map(({ name, offset }) => {
      const line = String(lineAt(source.text, offset));
      return `Node '${nodeId}' (${source.label} line ${line}) uses '$INPUTS.${name}' ${refusal(name, source.runtime)}`;
    });
}

function refusal(name: string, runtime: ExecInputSource['runtime']): string {
  const key = inputEnvKey(name);
  if (runtime === 'sh')
    return `inside single quotes or a quoted heredoc, where bash expands nothing. Read it as "$${key}" outside them.`;
  const read = runtime === 'bun' ? `input('${name}') from 'archon:script'` : `os.environ['${key}']`;
  return `in a script, which Archon does not fill, in code or in a comment. Read it with ${read}.`;
}

/** The 1-based line of `offset`. */
export function lineAt(text: string, offset: number): number {
  return text.slice(0, offset).split('\n').length;
}

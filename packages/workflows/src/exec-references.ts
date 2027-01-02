/**
 * What `$INPUTS.<name>` and the engine's own variables (`$ARTIFACTS_DIR`, `$DOCS_DIR`) mean in
 * executable text, the same for a workflow run directly and one that is included. Where bash
 * expands variables, the reference becomes a read of the environment variable that holds the
 * value, so no value enters shell source: input text cannot run as code (#2115), and a path
 * keeps its backslashes and spaces (#6675). Where bash expands nothing, it is refused. A
 * script refuses `$INPUTS.<name>`; the engine's variables are pasted into it.
 */
import { ENGINE_VARIABLE_REF_SOURCE } from './engine-controlled-variables';
import type { ExecInputSource } from './exec-input-validation';
import { INPUT_REF_SOURCE, templateToken, type TemplateToken } from './output-ref';
import { inputEnvKey } from './schemas';
import { scanShellDollars } from './shell-scan';

type ExecBody = Pick<ExecInputSource, 'text' | 'runtime'>;

export interface ExecReference {
  readonly name: string;
  readonly offset: number;
  /** False where the reference cannot get its value, so the body is refused. */
  readonly delivered: boolean;
}

/**
 * The references `refSource` matches in an executable body, in order; its first group is the
 * name. In a shell comment, or after a backslash, the text is not one. A script's own
 * comments and strings are not told apart from its code.
 */
function execReferences({ text, runtime }: ExecBody, refSource: string): readonly ExecReference[] {
  const matches = [...text.matchAll(new RegExp(refSource, 'g'))];
  if (matches.length === 0) return [];
  const dollars = runtime === 'sh' ? scanShellDollars(text) : undefined;
  return matches.flatMap(({ index: offset, 1: name = '' }) => {
    const context = dollars?.get(offset)?.context;
    if (context === 'escaped' || context === 'comment') return [];
    return [{ name, offset, delivered: context === 'expands' }];
  });
}

/** The `$INPUTS.<name>` references of an executable body, in order. */
export function execInputReferences(body: ExecBody): readonly ExecReference[] {
  return execReferences(body, INPUT_REF_SOURCE);
}

/**
 * Renders the references bash can deliver; the others stay as written. `${V+"$V"}` gives the
 * exact value, as one word, both bare and inside the author's double quotes, where `"${V}"`
 * would close them.
 */
function shellReadToken(
  template: string,
  refSource: string,
  envKey: (name: string) => string
): TemplateToken {
  const delivered = new Set(
    execReferences({ text: template, runtime: 'sh' }, refSource)
      .filter(reference => reference.delivered)
      .map(reference => reference.offset)
  );
  return templateToken(refSource, match => {
    if (!delivered.has(match.index)) return undefined;
    const key = envKey(match[1]);
    return `\${${key}+"$${key}"}`;
  });
}

export function shellInputRefToken(template: string): TemplateToken {
  return shellReadToken(template, INPUT_REF_SOURCE, inputEnvKey);
}

/**
 * `assertValue` throws for a variable that has no value in this run. Its environment variable
 * is then empty, and bash would read that as an empty path.
 */
export function shellEngineVariableToken(
  template: string,
  assertValue: (name: string) => unknown
): TemplateToken {
  return shellReadToken(template, ENGINE_VARIABLE_REF_SOURCE, name => {
    assertValue(name);
    return name;
  });
}

/** One message for each reference in `source` that cannot get its value, in line order. */
export function refusedReferences(nodeId: string, source: ExecInputSource): string[] {
  const inputs = execInputReferences(source).map(({ name, ...reference }) => ({
    ...reference,
    problem: `'$INPUTS.${name}' ${inputRefusal(name, source.runtime)}`,
  }));
  const engine =
    source.runtime === 'sh'
      ? execReferences(source, ENGINE_VARIABLE_REF_SOURCE).map(({ name, ...reference }) => ({
          ...reference,
          problem: `'$${name}' ${engineVariableRefusal(name)}`,
        }))
      : [];
  return [...inputs, ...engine]
    .filter(reference => !reference.delivered)
    .sort((a, b) => a.offset - b.offset)
    .map(({ offset, problem }) => {
      const line = String(lineAt(source.text, offset));
      return `Node '${nodeId}' (${source.label} line ${line}) uses ${problem}`;
    });
}

const EXPANDS_NOTHING = 'inside single quotes or a quoted heredoc, where bash expands nothing.';

function inputRefusal(name: string, runtime: ExecInputSource['runtime']): string {
  const key = inputEnvKey(name);
  if (runtime === 'sh') return `${EXPANDS_NOTHING} Read it as "$${key}" outside them.`;
  const read = runtime === 'bun' ? `input('${name}') from 'archon:script'` : `os.environ['${key}']`;
  return `in a script, which Archon does not fill, in code or in a comment. Read it with ${read}.`;
}

function engineVariableRefusal(name: string): string {
  return (
    `${EXPANDS_NOTHING} Read it as "$${name}" outside them, or write \${${name}} when a shell ` +
    "runs this text later, as 'trap' and 'bash -c' do."
  );
}

/** The 1-based line of `offset`. */
export function lineAt(text: string, offset: number): number {
  return text.slice(0, offset).split('\n').length;
}

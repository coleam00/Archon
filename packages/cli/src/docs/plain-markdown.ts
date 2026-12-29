/** Turns a Starlight page's Markdown or MDX into Markdown a reader without the site can use. */

/** The marker of the code fence the current line is inside, or undefined outside one. */
export type FenceState = string | undefined;

/** The fence state after `line`. */
export function nextFence(fence: FenceState, line: string): FenceState {
  const marker = /^[\s>]*(`{3,}|~{3,})(.*)$/.exec(line);
  if (marker?.[1] === undefined) return fence;
  if (fence === undefined) return marker[1];
  return marker[1].startsWith(fence) && marker[2]?.trim() === '' ? undefined : fence;
}

/**
 * Outside code fences: an aside (`:::note[Title]`) becomes a block quote that starts with its
 * type and title, and an HTML comment on a line of its own goes. In MDX, imports and exports go
 * too, and a component leaves its `title` or `label` and its content.
 */
export function plainMarkdown(source: string, { mdx }: { mdx: boolean }): string {
  const out: string[] = [];
  let fence: FenceState;
  let aside = false;
  const emit = (line: string): void => {
    // What was removed leaves blank lines around it; one is enough.
    if (fence === undefined && line === '' && (out.length === 0 || out.at(-1) === '')) return;
    out.push(aside ? `> ${line}`.trimEnd() : line);
  };
  for (const { text, code } of mdx ? withoutComponents(source) : markdownLines(source)) {
    if (code) {
      fence = nextFence(fence, text);
      emit(text);
      continue;
    }
    const opening = /^\s*:::([a-z]+)(?:\[(.*)\])?\s*$/.exec(text);
    if (opening?.[1] !== undefined) {
      const type = opening[1].charAt(0).toUpperCase() + opening[1].slice(1);
      aside = true;
      emit(`**${opening[2] === undefined ? type : `${type}: ${opening[2]}`}**`);
      emit('');
    } else if (aside && /^\s*:::\s*$/.test(text)) aside = false;
    else if (!/^\s*<!--.*-->\s*$/.test(text)) emit(text.trimEnd());
  }
  return `${out.join('\n').trimEnd()}\n`;
}

interface MarkdownLine {
  text: string;
  /** Whether the line is part of a fenced block, its fences included. */
  code: boolean;
}

function* markdownLines(source: string): Generator<MarkdownLine> {
  let fence: FenceState;
  for (const text of source.split('\n')) {
    const inside = fence !== undefined;
    fence = nextFence(fence, text);
    yield { text, code: inside || fence !== undefined };
  }
}

/** The lines of an MDX page without its imports, exports and component tags. */
function* withoutComponents(source: string): Generator<MarkdownLine> {
  let depth = 0;
  for (const { text: segment, code } of segments(source)) {
    const text = code ? segment : tagsOnOwnLines(withoutModuleCode(segment));
    for (const line of text.split('\n')) {
      const tag = code ? null : COMPONENT_TAG.exec(line);
      if (tag !== null) depth += depthChange(tag);
      // Content is indented by two spaces for each component around it.
      const kept = tag ? titleLines(tag) : [line.replace(new RegExp(`^ {0,${depth * 2}}`), '')];
      yield* kept.map(part => ({ text: part, code }));
    }
  }
}

const COMPONENT_TAG = /^<(\/?)[A-Z]([^>]*)>$/;

/** What stays of a component's tag: its title, set apart from the text around it. */
function titleLines([, , attributes = '']: RegExpExecArray): string[] {
  const title = /\b(?:title|label)="([^"]*)"/.exec(attributes)?.[1];
  return title === undefined ? [''] : ['', `**${title}**`, ''];
}

function depthChange([, slash, attributes = '']: RegExpExecArray): number {
  if (slash === '/') return -1;
  return attributes.endsWith('/') ? 0 : 1;
}

/** Runs of consecutive lines that are all code or all prose. */
function segments(source: string): MarkdownLine[] {
  const runs: MarkdownLine[] = [];
  for (const { text, code } of markdownLines(source)) {
    const last = runs.at(-1);
    if (last?.code === code) last.text += `\n${text}`;
    else runs.push({ text, code });
  }
  return runs;
}

/** MDX module code starts a block with `import` or `export` and runs to the next blank line. */
function withoutModuleCode(prose: string): string {
  return prose
    .split(/\n[ \t]*\n/)
    .filter(block => !/^\s*(?:import|export)\s/.test(block))
    .join('\n\n');
}

/** Puts each component tag on a line of its own; one inside inline code is text. */
function tagsOnOwnLines(prose: string): string {
  return prose.replace(/(`+)[\s\S]*?\1|<\/?[A-Z][^>]*>/g, match =>
    match.startsWith('`') ? match : `\n${match.replace(/\s+/g, ' ')}\n`
  );
}

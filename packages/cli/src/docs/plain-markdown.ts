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

/** What an MDX page adds to its Markdown: an import, or a component on a line of its own. */
const MDX_LINE = /^(?:import\s.*\sfrom\s.*;|<[A-Z][^>]*\/>)\s*$/;

/**
 * Outside code fences: an aside (`:::note[Title]`) becomes a block quote that starts with its
 * type and title, and an HTML comment on a line of its own goes. In MDX, one-line imports and
 * self-closing components go too.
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
  for (const text of source.split('\n')) {
    const inside = fence !== undefined;
    fence = nextFence(fence, text);
    if (inside || fence !== undefined) {
      emit(text);
      continue;
    }
    if (mdx && MDX_LINE.test(text)) continue;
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

/**
 * Display shortening for the long directories a run keeps repeating in its tool calls.
 *
 * Only the paths the server names for the run (`run.known_paths`) are shortened, by exact
 * substring match. Nothing here reads what a command means, and nothing is rewritten:
 * joining the parts gives back the recorded text, which callers keep for the exact view.
 */
import type { components } from '@/lib/api.generated';

export type KnownPath = components['schemas']['WorkflowRunDetail']['run']['known_paths'][number];

const TOKENS: Record<KnownPath['kind'], string> = {
  worktree: '‹worktree›',
  run_artifacts: '‹run›',
  artifact_runs: '‹runs›',
  workflow_source: '‹source›',
};

export function pathToken(kind: KnownPath['kind']): string {
  return TOKENS[kind];
}

/** A known path found in the text: what stands in for it, and the text it replaced. */
export interface PathPart {
  token: string;
  path: string;
}

export type ShortenedPart = string | PathPart;

interface Spelling {
  kind: KnownPath['kind'];
  spelling: string;
}

/**
 * Every spelling of every known path, longest first so a nested directory wins over its
 * parent. A Windows run records backslashes while its agent's shell commands mostly use
 * forward slashes, so both spellings count.
 */
function spellingsOf(known: readonly KnownPath[], kind?: KnownPath['kind']): Spelling[] {
  const seen = new Set<string>();
  const spellings: Spelling[] = [];
  for (const entry of known) {
    if (kind !== undefined && entry.kind !== kind) continue;
    const path = entry.path.replace(/[/\\]+$/, '');
    if (path.length === 0) continue;
    for (const spelling of [path, path.replaceAll('\\', '/'), path.replaceAll('/', '\\')]) {
      if (seen.has(spelling)) continue;
      seen.add(spelling);
      spellings.push({ kind: entry.kind, spelling });
    }
  }
  return spellings.sort((a, b) => b.spelling.length - a.spelling.length);
}

/** What may follow a whole path: the end, a separator, a quote, whitespace or a shell operator. */
const AFTER_PATH = new Set(['/', '\\', '"', "'", ' ', '\t', '\n', '\r', ';', '&', '|', ')']);
/** What may not come before one: more of a path, so `/x/run` is not found in `/y/x/run`. */
const PATH_CHAR = /[A-Za-z0-9._~/\\-]/;

function wholePathAt(text: string, at: number, spelling: string): boolean {
  if (!text.startsWith(spelling, at)) return false;
  const next = text[at + spelling.length];
  const previous = text[at - 1];
  return (
    (next === undefined || AFTER_PATH.has(next)) &&
    (previous === undefined || !PATH_CHAR.test(previous))
  );
}

/**
 * `text` with every known path replaced by its token. A path followed by more of a name
 * (`<worktree>-old`) is a different directory and stays as it is, as does every path the
 * server did not name.
 */
export function shortenText(text: string, known: readonly KnownPath[]): ShortenedPart[] {
  const spellings = spellingsOf(known);
  const parts: ShortenedPart[] = [];
  if (spellings.length === 0) return [text];
  const firstChars = new Set(spellings.map(s => s.spelling[0]));
  let literalStart = 0;
  let at = 0;
  while (at < text.length) {
    const hit = firstChars.has(text[at])
      ? spellings.find(s => wholePathAt(text, at, s.spelling))
      : undefined;
    if (hit === undefined) {
      at += 1;
      continue;
    }
    if (at > literalStart) parts.push(text.slice(literalStart, at));
    parts.push({ token: TOKENS[hit.kind], path: hit.spelling });
    at += hit.spelling.length;
    literalStart = at;
  }
  if (literalStart < text.length) parts.push(text.slice(literalStart));
  return parts;
}

/**
 * `command` without the `cd <worktree> && ` it starts with, in any quoting or slash
 * spelling, and whether there was one. Any other leading `cd` is kept: the command then
 * runs somewhere the reader has to see.
 */
export function stripWorktreeCd(
  command: string,
  known: readonly KnownPath[]
): { command: string; stripped: boolean } {
  for (const { spelling } of spellingsOf(known, 'worktree')) {
    for (const quote of ['"', "'", '']) {
      const prefix = `cd ${quote}${spelling}${quote} && `;
      if (command.startsWith(prefix))
        return { command: command.slice(prefix.length), stripped: true };
    }
  }
  return { command, stripped: false };
}

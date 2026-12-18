/**
 * What a `command:` name resolves to under a workflow source. `path` of a found or empty
 * command is the file as an author knows it (`plan.md`, `triage/plan.md`,
 * `<pack>/[<group>/]<workflow>/commands/plan.md`), the same whether the roots are a live checkout or
 * a run's frozen capture. Kept free of dependencies so the flat and packaged readers can
 * both return it.
 */
export type CommandResolution =
  | { kind: 'found'; path: string; content: string }
  | { kind: 'empty'; path: string }
  | {
      kind: 'unreadable';
      path: string;
      message: string;
      cause: unknown;
      /** `inspect`: a search directory could not be listed; `read`: the matched file. */
      operation: 'inspect' | 'read';
    }
  | { kind: 'not_found'; tried: readonly string[] };

/** The one rule for what counts as an empty command body. */
export function commandBody(
  path: string,
  content: string
): Extract<CommandResolution, { kind: 'found' | 'empty' }> {
  return content.trim() ? { kind: 'found', path, content } : { kind: 'empty', path };
}

/**
 * Whether a statement only reads.
 *
 * The adapter asks this twice for every statement: which shape runs it (the rows it answers, or
 * a change count) and whether a slow one belongs in `db.sqlite_slow_read`. Both call sites ask
 * here rather than each testing the text its own way.
 *
 * The text is read because SQLite exposes no such fact. `Statement.columnNames` is non-empty for
 * `INSERT … RETURNING` too, which is a write that returns rows.
 *
 * A `WITH` statement runs the statement after its CTE list, so the leading word does not name what
 * it does. A CTE body is a parenthesised statement that may hold quotes, comments and nested
 * parentheses, and a CTE may name its columns — `tree(id) AS (…)` — so the list is walked as the
 * grammar defines it rather than matched on the text.
 */

/**
 * Verbs whose statement returns rows and writes nothing.
 *
 * `PRAGMA` is here for the reads this adapter runs through a statement wrapper — `table_info` and
 * `main.schema_version`. A `PRAGMA` that assigns is run through `Database.run`, which is not timed.
 */
const READ_VERBS = new Set(['SELECT', 'VALUES', 'PRAGMA', 'EXPLAIN']);

/**
 * Reads the verb of `sql`'s statement: its first word, or for a `WITH` statement the verb after the
 * CTE list. A statement the scan cannot name answers nothing, which counts as a write: a write must
 * never be reported as a read, so an unreadable statement is not one this will claim.
 */
export function isReadStatement(sql: string): boolean {
  return READ_VERBS.has(statementVerb(sql));
}

/** The leading verb of one statement. A multi-statement string is classified by its first. */
export function statementVerb(sql: string): string {
  const leading = firstWord(sql, 0);
  if (leading !== 'WITH') return leading;
  const afterList = cteListEnd(sql);
  return afterList < 0 ? '' : firstWord(sql, afterList);
}

/**
 * The index just past a `WITH` list's last CTE body, where the statement's own verb starts, or -1
 * when the text is not a list this can follow.
 */
function cteListEnd(sql: string): number {
  let at = skipSpace(sql, 'WITH'.length);
  if (wordAt(sql, at) === 'RECURSIVE') at = skipSpace(sql, at + 'RECURSIVE'.length);
  for (;;) {
    const body = cteEnd(sql, at);
    if (body < 0) return -1;
    at = skipSpace(sql, body);
    if (sql[at] !== ',') return at;
    at = skipSpace(sql, at + 1);
  }
}

/** The index just past the CTE starting at `from`, or -1 when the text is not one. */
function cteEnd(sql: string, from: number): number {
  const name = wordAt(sql, from);
  if (name === '') return -1;
  let at = skipSpace(sql, from + name.length);
  // A CTE may name its columns: `tree(id) AS (…)`.
  if (sql[at] === '(') at = skipSpace(sql, skipBalanced(sql, at));
  if (wordAt(sql, at) !== 'AS') return -1;
  at = skipSpace(sql, at + 'AS'.length);
  // `AS [NOT] [MATERIALIZED] (…)`: the modifiers do not move the body out of its parentheses.
  for (;;) {
    const modifier = wordAt(sql, at);
    if (modifier !== 'NOT' && modifier !== 'MATERIALIZED') break;
    at = skipSpace(sql, at + modifier.length);
  }
  if (sql[at] !== '(') return -1;
  return skipBalanced(sql, at);
}

/** The first identifier in `sql` at or after `from`, skipping quoted text and comments. */
function firstWord(sql: string, from: number): string {
  let i = from;
  while (i < sql.length) {
    const quotedEnd = endOfQuoted(sql, i);
    if (quotedEnd !== i) {
      i = quotedEnd;
      continue;
    }
    const word = wordAt(sql, i);
    if (word !== '') return word;
    i += 1;
  }
  return '';
}

const isIdentifierStart = (code: number): boolean =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;

const isIdentifierPart = (code: number): boolean =>
  isIdentifierStart(code) || (code >= 48 && code <= 57);

/** The identifier starting at `at`, upper-cased, or `''` when no identifier starts there. */
function wordAt(sql: string, at: number): string {
  if (!isIdentifierStart(sql.charCodeAt(at))) return '';
  let end = at + 1;
  while (end < sql.length && isIdentifierPart(sql.charCodeAt(end))) end += 1;
  return sql.slice(at, end).toUpperCase();
}

/** The index of the first character after `at` that is not whitespace. */
function skipSpace(sql: string, at: number): number {
  let i = at;
  while (i < sql.length && /\s/.test(sql[i] as string)) i += 1;
  return i;
}

/** The index past the parenthesised group opening at `open`, quotes and comments included. */
function skipBalanced(sql: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < sql.length) {
    const quotedEnd = endOfQuoted(sql, i);
    if (quotedEnd !== i) {
      i = quotedEnd;
      continue;
    }
    const char = sql[i];
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    i += 1;
    if (depth === 0) return i;
  }
  return sql.length;
}

/**
 * The index past the quoted text or comment starting at `at`, or `at` itself when none starts
 * there. Unterminated quoted text runs to the end of the string, so a truncated statement never
 * names its verb from the words inside it.
 */
function endOfQuoted(sql: string, at: number): number {
  const close = (from: number, terminator: string): number => {
    const end = sql.indexOf(terminator, from);
    return end < 0 ? sql.length : end + terminator.length;
  };
  const char = sql[at];
  const next = sql[at + 1];
  if (char === '-' && next === '-') return close(at + 2, '\n');
  if (char === '/' && next === '*') return close(at + 2, '*/');
  if (char === '[') return close(at + 1, ']');
  if (char !== "'" && char !== '"' && char !== '`') return at;
  // A doubled quote is an escaped one, so the content after it does not close the string.
  let i = at + 1;
  while (i < sql.length) {
    if (sql[i] !== char) {
      i += 1;
      continue;
    }
    if (sql[i + 1] === char) {
      i += 2;
      continue;
    }
    return i + 1;
  }
  return sql.length;
}

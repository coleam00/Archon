/**
 * Lexing helpers for reading Archon's own bundled DDL (`migrations/000_combined.sql`).
 * They are not a SQL parser: they only keep quoted text intact while skipping comments.
 */

/**
 * Advance past a SQL string literal / quoted identifier that opens at `start`,
 * returning the index of its closing quote. Doubled quotes escape.
 */
export function skipQuoted(sql: string, start: number): number {
  const quote = sql[start];
  for (let i = start + 1; i < sql.length; i++) {
    if (sql[i] !== quote) continue;
    // A doubled quote escapes itself — not the end of the literal.
    if (sql[i + 1] === quote) i++;
    else return i;
  }
  return sql.length;
}

/** Remove SQL line and block comments, preserving quoted text. */
export function stripSqlComments(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    if (sql[i] === "'" || sql[i] === '"') {
      const end = skipQuoted(sql, i);
      out += sql.slice(i, end + 1);
      i = end + 1;
    } else if (sql[i] === '-' && sql[i + 1] === '-') {
      i = skipLineComment(sql, i);
    } else if (sql[i] === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
    } else {
      out += sql[i];
      i++;
    }
  }
  return out;
}

function skipLineComment(sql: string, start: number): number {
  let i = start;
  while (i < sql.length && sql[i] !== '\n') i++;
  return i;
}

import { Database } from 'bun:sqlite';
import { getSchemaSQL } from '../bundled-schema';

/**
 * One dialect's schema as the parity check compares it. Both sides are reduced to
 * the same vocabulary by the rules listed on SPELLING_EQUIVALENTS, so a remaining
 * difference is a real one.
 */
export interface SchemaShape {
  /** `table.column` → `not null default now`, `null`, ... */
  columns: Map<string, string>;
  /** `unique table(a, b desc)`, `table(a) partial`, ... Index names are not compared. */
  indexes: Set<string>;
}

export interface ParityDifference {
  object: string;
  sqlite: string;
  postgres: string;
}

/**
 * Default spellings that mean the same value in both dialects. This list and the
 * structural rules below are every equivalence the parity check applies:
 * - a Postgres `::type` cast and outer parentheses are dropped from a default;
 * - SERIAL/BIGSERIAL, a `nextval(...)` default and SQLite's INTEGER PRIMARY KEY
 *   AUTOINCREMENT are all `not null default sequence`; SQLite's plain INTEGER PRIMARY
 *   KEY, used for single-row tables, compares as Postgres INTEGER PRIMARY KEY does;
 * - a primary-key column is not null (SQLite admits NULL in a non-INTEGER key only
 *   as a kept historical bug; Archon never writes one);
 * - a PRIMARY KEY or UNIQUE constraint is a unique index on its columns;
 * - index names are not compared, and a partial index's predicate is compared by
 *   presence only, because each dialect spells JSON and array tests differently.
 */
const SPELLING_EQUIVALENTS: readonly { canonical: string; spellings: readonly string[] }[] = [
  { canonical: 'now', spellings: ['now()', 'current_timestamp', "datetime('now')"] },
  { canonical: 'uuid', spellings: ['gen_random_uuid()', 'lower(hex(randomblob(16)))'] },
  { canonical: '1', spellings: ['true'] },
  { canonical: '0', spellings: ['false'] },
];

function normalizeDefault(expression: string | null): string | null {
  if (expression === null) return null;
  let value = expression.replace(/::[a-z_][a-z0-9_ ]*(?:\[\])?/gi, '').trim();
  while (value.startsWith('(') && readBalancedParens(value, 0).length === value.length - 2) {
    value = value.slice(1, -1).trim();
  }
  if (/^nextval\(/i.test(value)) return 'sequence';
  const lower = value.toLowerCase();
  return SPELLING_EQUIVALENTS.find(entry => entry.spellings.includes(lower))?.canonical ?? value;
}

function columnShape(notNull: boolean, defaultValue: string | null): string {
  return `${notNull ? 'not null' : 'null'}${defaultValue === null ? '' : ` default ${defaultValue}`}`;
}

function indexShape(table: string, columns: string[], unique: boolean, partial: boolean): string {
  return `${unique ? 'unique ' : ''}${table}(${columns.join(', ')})${partial ? ' partial' : ''}`;
}

/** Every column and index on one side and not the other, or declared differently. */
export function schemaDifferences(sqlite: SchemaShape, postgres: SchemaShape): ParityDifference[] {
  const differences: ParityDifference[] = [];
  for (const column of new Set([...sqlite.columns.keys(), ...postgres.columns.keys()])) {
    const sqliteShape = sqlite.columns.get(column) ?? 'absent';
    const postgresShape = postgres.columns.get(column) ?? 'absent';
    if (sqliteShape !== postgresShape) {
      differences.push({
        object: `column ${column}`,
        sqlite: sqliteShape,
        postgres: postgresShape,
      });
    }
  }
  for (const index of new Set([...sqlite.indexes, ...postgres.indexes])) {
    const inSqlite = sqlite.indexes.has(index);
    if (inSqlite !== postgres.indexes.has(index)) {
      differences.push({
        object: `index ${index}`,
        sqlite: inSqlite ? 'present' : 'absent',
        postgres: inSqlite ? 'absent' : 'present',
      });
    }
  }
  return differences.sort((a, b) => a.object.localeCompare(b.object));
}

/** The schema a SQLite file holds, read from its catalog. */
export function sqliteSchemaShape(dbPath: string): SchemaShape {
  const db = new Database(dbPath, { readonly: true });
  try {
    const shape: SchemaShape = { columns: new Map(), indexes: new Set() };
    const tables = db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
    for (const { name: table } of tables) {
      const columns = db.query(`PRAGMA table_info('${table}')`).all() as {
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
        pk: number;
      }[];
      const keyColumns = columns.filter(column => column.pk > 0).length;
      const { sql } = db
        .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(table) as { sql: string };
      for (const column of columns) {
        // The rowid alias has no index row; its key is unique all the same.
        const rowidAlias = keyColumns === 1 && column.pk === 1 && /^integer$/i.test(column.type);
        if (rowidAlias) shape.indexes.add(indexShape(table, [column.name], true, false));
        shape.columns.set(
          `${table}.${column.name}`,
          rowidAlias && /\bAUTOINCREMENT\b/i.test(sql)
            ? columnShape(true, 'sequence')
            : columnShape(
                column.notnull === 1 || column.pk > 0,
                normalizeDefault(column.dflt_value)
              )
        );
      }
      const indexes = db.query(`PRAGMA index_list('${table}')`).all() as {
        name: string;
        unique: number;
        partial: number;
      }[];
      for (const index of indexes) {
        const keys = (
          db.query(`PRAGMA index_xinfo('${index.name}')`).all() as {
            name: string | null;
            desc: number;
            key: number;
          }[]
        )
          .filter(key => key.key === 1)
          .map(key => `${key.name ?? '<expression>'}${key.desc ? ' desc' : ''}`);
        shape.indexes.add(indexShape(table, keys, index.unique === 1, index.partial === 1));
      }
    }
    return shape;
  } finally {
    db.close();
  }
}

const TABLE_CONSTRAINTS = new Set([
  'check',
  'constraint',
  'exclude',
  'foreign',
  'primary',
  'unique',
]);
// Keywords that end a DEFAULT expression inside a column declaration.
const COLUMN_CONSTRAINT_KEYWORDS = new Set([
  'CHECK',
  'COLLATE',
  'CONSTRAINT',
  'GENERATED',
  'NOT',
  'NULL',
  'PRIMARY',
  'REFERENCES',
  'UNIQUE',
]);

interface ParsedColumn {
  name: string;
  notNull: boolean;
  defaultValue: string | null;
  primary: boolean;
  unique: boolean;
}

function unquote(identifier: string): string {
  return identifier.startsWith('"') ? identifier.slice(1, -1) : identifier.toLowerCase();
}

/** Words, quoted strings and whole parenthesised groups at the top level of `text`. */
function topLevelTokens(text: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (/\s/.test(char)) {
      i++;
    } else if (char === "'" || char === '"') {
      const end = skipQuoted(text, i);
      tokens.push(text.slice(i, end + 1));
      i = end + 1;
    } else if (char === '(') {
      const inner = readBalancedParens(text, i);
      tokens.push(`(${inner})`);
      i += inner.length + 2;
    } else {
      let end = i;
      while (end < text.length && !/[\s('"]/.test(text[end])) end++;
      tokens.push(text.slice(i, end));
      i = end;
    }
  }
  return tokens;
}

function parseColumn(declaration: string): ParsedColumn {
  const tokens = topLevelTokens(declaration);
  const column: ParsedColumn = {
    name: unquote(tokens[0]),
    notNull: false,
    defaultValue: null,
    primary: false,
    unique: false,
  };
  if (/^(small|big)?serial$/i.test(tokens[1] ?? '')) {
    column.notNull = true;
    column.defaultValue = 'sequence';
  }
  for (let i = 1; i < tokens.length; i++) {
    const word = tokens[i].toUpperCase();
    if (word === 'NOT' && tokens[i + 1]?.toUpperCase() === 'NULL') {
      column.notNull = true;
      i++;
    } else if (word === 'PRIMARY') {
      column.primary = true;
      column.notNull = true;
    } else if (word === 'UNIQUE') {
      column.unique = true;
    } else if (word === 'DEFAULT' && tokens[i - 1].toUpperCase() !== 'SET') {
      let end = i + 1;
      while (end < tokens.length && !COLUMN_CONSTRAINT_KEYWORDS.has(tokens[end].toUpperCase())) {
        end++;
      }
      column.defaultValue = normalizeDefault(tokens.slice(i + 1, end).join(''));
      i = end - 1;
    }
  }
  return column;
}

function indexColumns(list: string): string[] {
  return splitTopLevelCommas(list).map(part => {
    const tokens = topLevelTokens(part);
    const descending = tokens.some(token => token.toUpperCase() === 'DESC');
    const identifier = /^(?:"[^"]+"|[a-z_][a-z0-9_]*)$/i.test(tokens[0] ?? '');
    return `${identifier ? unquote(tokens[0]) : '<expression>'}${descending ? ' desc' : ''}`;
  });
}

/** The migration's tables and indexes as replayed so far. */
interface Replay {
  columns: Map<string, Map<string, string>>;
  indexes: Map<string, { table: string; shape: string; columns: string[] }>;
  derived: { table: string; owner: string }[];
}

const IDENTIFIER = '("?[a-z0-9_]+"?)';

/**
 * The name Postgres gives an unnamed PRIMARY KEY or UNIQUE constraint (makeObjectName):
 * `table_pkey` or `table_col1_col2_key`, the longer part trimmed to fit 63 bytes.
 * It lets `DROP CONSTRAINT` remove the index a constraint created.
 */
function constraintName(table: string, keys: string[], primary: boolean): string {
  const label = primary ? 'pkey' : 'key';
  const columns = primary ? '' : keys.map(key => key.split(' ')[0]).join('_');
  const available = 63 - label.length - 1 - (columns ? 1 : 0);
  let tableChars = table.length;
  let columnChars = columns.length;
  while (tableChars + columnChars > available) {
    if (tableChars > columnChars) tableChars--;
    else columnChars--;
  }
  return [table.slice(0, tableChars), columns.slice(0, columnChars), label]
    .filter(Boolean)
    .join('_');
}

function addIndex(
  replay: Replay,
  name: string,
  table: string,
  keys: string[],
  unique: boolean,
  partial: boolean
): void {
  if (replay.indexes.has(name)) return;
  replay.indexes.set(name, {
    table,
    shape: indexShape(table, keys, unique, partial),
    columns: keys,
  });
}

function addColumn(replay: Replay, table: string, declaration: string): void {
  const tableColumns = replay.columns.get(table);
  if (!tableColumns) throw new Error(`Schema parity: column added to unknown table ${table}`);
  const column = parseColumn(declaration);
  // ADD COLUMN IF NOT EXISTS is a no-op on a column CREATE TABLE already declared.
  if (tableColumns.has(column.name)) return;
  tableColumns.set(column.name, columnShape(column.notNull, column.defaultValue));
  if (column.primary || column.unique) {
    const name = constraintName(table, [column.name], column.primary);
    addIndex(replay, name, table, [column.name], true, false);
  }
}

function addTableConstraint(replay: Replay, table: string, tokens: string[]): void {
  const named = tokens[0].toUpperCase() === 'CONSTRAINT';
  const kind = (named ? tokens[2] : tokens[0]).toUpperCase();
  if (kind !== 'PRIMARY' && kind !== 'UNIQUE') return;
  const list = tokens.find(token => token.startsWith('('));
  if (!list) throw new Error(`Schema parity: no column list in ${tokens.join(' ')}`);
  const keys = indexColumns(list.slice(1, -1));
  const name = named ? unquote(tokens[1]) : constraintName(table, keys, kind === 'PRIMARY');
  addIndex(replay, name, table, keys, true, false);
  if (kind !== 'PRIMARY') return;
  const tableColumns = replay.columns.get(table);
  for (const key of keys) {
    const shape = tableColumns?.get(key);
    if (shape) tableColumns?.set(key, shape.replace(/^null/, 'not null'));
  }
}

function replayCreateTable(replay: Replay, statement: string): boolean {
  const match = new RegExp(`^CREATE TABLE (?:IF NOT EXISTS )?${IDENTIFIER} ?\\(`, 'i').exec(
    statement
  );
  if (!match) return false;
  const table = unquote(match[1]);
  if (replay.columns.has(table)) return true;
  replay.columns.set(table, new Map());
  for (const declaration of splitTopLevelCommas(
    readBalancedParens(statement, match[0].length - 1)
  )) {
    const tokens = topLevelTokens(declaration);
    if (TABLE_CONSTRAINTS.has(tokens[0].toLowerCase())) addTableConstraint(replay, table, tokens);
    else addColumn(replay, table, declaration);
  }
  return true;
}

function replayCreateDerivedTable(replay: Replay, statement: string): boolean {
  const match = new RegExp(
    `^CREATE TABLE (?:IF NOT EXISTS )?${IDENTIFIER} AS SELECT \\* FROM ${IDENTIFIER} WHERE false$`,
    'i'
  ).exec(statement);
  if (match) replay.derived.push({ table: unquote(match[1]), owner: unquote(match[2]) });
  return match !== null;
}

function replayCreateIndex(replay: Replay, statement: string): boolean {
  const match = new RegExp(
    `^CREATE (UNIQUE )?INDEX (?:IF NOT EXISTS )?${IDENTIFIER} ON ${IDENTIFIER}(?: USING \\w+)? ?\\(`,
    'i'
  ).exec(statement);
  if (!match) return false;
  const list = readBalancedParens(statement, match[0].length - 1);
  const rest = statement.slice(match[0].length + list.length + 1);
  const partial = /^\s*WHERE\b/i.test(rest);
  addIndex(replay, unquote(match[2]), unquote(match[3]), indexColumns(list), !!match[1], partial);
  return true;
}

function replayDrop(replay: Replay, statement: string): boolean {
  const match = new RegExp(`^DROP (INDEX|TABLE) (?:IF EXISTS )?${IDENTIFIER}$`, 'i').exec(
    statement
  );
  if (!match) return false;
  const name = unquote(match[2]);
  if (match[1].toUpperCase() === 'INDEX') {
    replay.indexes.delete(name);
    return true;
  }
  replay.columns.delete(name);
  for (const [index, { table }] of replay.indexes) {
    if (table === name) replay.indexes.delete(index);
  }
  return true;
}

function dropColumn(replay: Replay, table: string, column: string): void {
  replay.columns.get(table)?.delete(column);
  for (const [name, index] of replay.indexes) {
    if (index.table === table && index.columns.some(key => key.split(' ')[0] === column)) {
      replay.indexes.delete(name);
    }
  }
}

function alterColumn(replay: Replay, table: string, column: string, change: string): void {
  const tableColumns = replay.columns.get(table);
  const current = tableColumns?.get(column);
  if (!tableColumns || !current) {
    throw new Error(`Schema parity: ALTER COLUMN on unknown column ${table}.${column}`);
  }
  const notNull = current.startsWith('not null');
  const defaultValue = /default (.*)$/.exec(current)?.[1] ?? null;
  const setDefault = /^SET DEFAULT (.+)$/is.exec(change);
  let next: string;
  if (setDefault) next = columnShape(notNull, normalizeDefault(setDefault[1]));
  else if (/^DROP DEFAULT$/i.test(change)) next = columnShape(notNull, null);
  else next = columnShape(/^SET NOT NULL$/i.test(change), defaultValue);
  tableColumns.set(column, next);
}

function replayAlterAction(replay: Replay, table: string, action: string): void {
  const add = /^ADD COLUMN (?:IF NOT EXISTS )?(.*)$/is.exec(action);
  if (add) return addColumn(replay, table, add[1]);
  const drop = new RegExp(`^DROP COLUMN (?:IF EXISTS )?${IDENTIFIER}$`, 'i').exec(action);
  if (drop) return dropColumn(replay, table, unquote(drop[1]));
  const alter = new RegExp(
    `^ALTER COLUMN ${IDENTIFIER} (SET DEFAULT .+|DROP DEFAULT|SET NOT NULL|DROP NOT NULL)$`,
    'is'
  ).exec(action);
  if (alter) return alterColumn(replay, table, unquote(alter[1]), alter[2]);
  // A PRIMARY KEY or UNIQUE constraint takes its index with it. Any other name is a
  // CHECK constraint or one a fresh database never had; neither is compared here.
  const dropConstraint = new RegExp(`^DROP CONSTRAINT (?:IF EXISTS )?${IDENTIFIER}$`, 'i').exec(
    action
  );
  if (dropConstraint) {
    replay.indexes.delete(unquote(dropConstraint[1]));
    return;
  }
  if (/^ADD CONSTRAINT "?\w+"? CHECK\b/i.test(action)) return;
  throw new Error(
    `Schema parity: the migration replay does not understand "ALTER TABLE ${table} ${action}". ` +
      'Teach postgresSchemaShape() this form so the comparison stays truthful.'
  );
}

function replayAlterTable(replay: Replay, statement: string): boolean {
  const match = new RegExp(`^ALTER TABLE (?:IF EXISTS )?${IDENTIFIER} `, 'i').exec(statement);
  if (!match) return false;
  const table = unquote(match[1]);
  for (const action of splitTopLevelCommas(statement.slice(match[0].length))) {
    replayAlterAction(replay, table, action.trim());
  }
  return true;
}

// Tried in order. A statement no handler claims goes to refuseUnreplayed().
const STATEMENT_HANDLERS = [
  replayCreateTable,
  replayCreateDerivedTable,
  replayCreateIndex,
  replayDrop,
  replayAlterTable,
];

// The one DO block the replay models: it gives the derived archive table its owner's
// later columns, which the derived-table step at the end reproduces.
const ARCHIVE_COLUMNS_DDL =
  "EXECUTE format('ALTER TABLE remote_agent_workflow_event_archive ADD COLUMN %I %s'";

/**
 * Throws on an unclaimed statement that could change a column or index: table or
 * index DDL in a form no handler matched (a schema-qualified or unnamed index,
 * CONCURRENTLY, ...), any DROP other than DROP TRIGGER, and DDL inside a DO block.
 * Comments, functions, triggers, sequences and data statements pass.
 */
function refuseUnreplayed(statement: string): void {
  const ddlInDo =
    /^DO\b/i.test(statement) &&
    /\b(ALTER|CREATE|DROP)\b/i.test(statement.replace(ARCHIVE_COLUMNS_DDL, ''));
  const tableOrIndexDdl = /^(CREATE (UNIQUE )?INDEX|CREATE TABLE|ALTER TABLE|DROP (?!TRIGGER\b))/i;
  if (!ddlInDo && !tableOrIndexDdl.test(statement)) return;
  throw new Error(
    `Schema parity: the migration replay does not understand "${statement.slice(0, 120)}". ` +
      'Teach postgresSchemaShape() this form so the comparison stays truthful.'
  );
}

/**
 * The schema a fresh database gets from `migrations/000_combined.sql`, read by
 * replaying its DDL in order. A statement or ALTER TABLE action that could change a
 * column or index but that this replay does not understand throws rather than being
 * skipped, because a silently wrong shape makes the comparison pass.
 */
export function postgresSchemaShape(): SchemaShape {
  // Comments are stripped first: the migration writes `);` inside prose comments
  // as a matter of house style, and the statement split is paren- and semicolon-sensitive.
  const replay: Replay = {
    columns: new Map(),
    indexes: new Map(),
    derived: [],
  };
  for (const statement of splitStatements(stripSqlComments(getSchemaSQL()))) {
    if (!STATEMENT_HANDLERS.some(handler => handler(replay, statement))) {
      refuseUnreplayed(statement);
    }
  }

  // Applied last: CREATE TABLE AS ran once, and the migration's DO block then adds
  // every later events column to the archive by type alone, so the archive ends with
  // all of its owner's columns, nullable and without defaults or indexes.
  for (const { table, owner } of replay.derived) {
    const ownerColumns = replay.columns.get(owner);
    if (!ownerColumns) throw new Error(`Missing schema owner: ${owner}`);
    replay.columns.set(
      table,
      new Map([...ownerColumns.keys()].map(name => [name, columnShape(false, null)]))
    );
  }

  const shape: SchemaShape = { columns: new Map(), indexes: new Set() };
  for (const [table, tableColumns] of replay.columns) {
    if (!table.startsWith('remote_agent_')) continue;
    for (const [column, declared] of tableColumns)
      shape.columns.set(`${table}.${column}`, declared);
  }
  for (const index of replay.indexes.values()) {
    if (index.table.startsWith('remote_agent_')) shape.indexes.add(index.shape);
  }
  return shape;
}

/** Split SQL on top-level semicolons, keeping quoted text and `$tag$` bodies whole. */
function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  for (let i = 0; i < sql.length; i++) {
    if (sql[i] === "'" || sql[i] === '"') {
      i = skipQuoted(sql, i);
    } else if (sql[i] === '$') {
      const tag = /^\$[a-z_]*\$/i.exec(sql.slice(i))?.[0];
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        i = end === -1 ? sql.length : end + tag.length - 1;
      }
    } else if (sql[i] === ';') {
      statements.push(sql.slice(start, i));
      start = i + 1;
    }
  }
  statements.push(sql.slice(start));
  return statements.map(statement => statement.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/**
 * Advance past a SQL string literal / quoted identifier that opens at `start`,
 * returning the index of its closing quote. Doubled quotes escape.
 */
function skipQuoted(sql: string, start: number): number {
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

/**
 * Return the text between the `(` at `openIndex` and its matching `)`, tracking
 * nesting depth so `REFERENCES t(id)` / `CHECK (id = 1)` / `DEFAULT NOW()` do
 * not end the body early. Throws rather than returning a truncated body — a
 * silently short column list is the failure mode this whole parser guards.
 */
export function readBalancedParens(sql: string, openIndex: number): string {
  let depth = 0;
  for (let i = openIndex; i < sql.length; i++) {
    if (sql[i] === "'" || sql[i] === '"') i = skipQuoted(sql, i);
    else if (sql[i] === '(') depth++;
    else if (sql[i] === ')' && --depth === 0) return sql.slice(openIndex + 1, i);
  }
  throw new Error(`Unbalanced parentheses in schema SQL at index ${openIndex}`);
}

/** Split a CREATE TABLE body on its top-level commas (depth- and quote-aware). */
function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "'" || body[i] === '"') i = skipQuoted(body, i);
    else if (body[i] === '(') depth++;
    else if (body[i] === ')') depth--;
    else if (body[i] === ',' && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

function skipLineComment(sql: string, start: number): number {
  let i = start;
  while (i < sql.length && sql[i] !== '\n') i++;
  return i;
}

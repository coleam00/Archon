import { describe, expect, test } from 'bun:test';
import { isReadStatement, statementVerb } from './statement-kind';

describe('the verb of a statement', () => {
  test.each([
    ['SELECT id FROM t', 'SELECT'],
    ['  \n\tSELECT 1', 'SELECT'],
    ['-- a note\nSELECT 1', 'SELECT'],
    ['/* a note */ SELECT 1', 'SELECT'],
    ['VALUES (1), (2)', 'VALUES'],
    ["PRAGMA table_info('t')", 'PRAGMA'],
    ['PRAGMA main.schema_version', 'PRAGMA'],
    ['EXPLAIN QUERY PLAN SELECT 1', 'EXPLAIN'],
    ['INSERT INTO t (a) VALUES (1)', 'INSERT'],
    ['BEGIN', 'BEGIN'],
    ['COMMIT', 'COMMIT'],
  ])('reads %p as %p', (sql, verb) => {
    expect(statementVerb(sql)).toBe(verb);
  });

  test.each([
    ['SELECT 1', true],
    ['PRAGMA table_info(t)', true],
    ['EXPLAIN QUERY PLAN SELECT 1', true],
    ['INSERT INTO t (a) VALUES (1) RETURNING a', false],
    ['UPDATE t SET a = 1', false],
    ['DELETE FROM t', false],
    ['CREATE TABLE t (a INTEGER)', false],
    ['BEGIN', false],
    ['VACUUM', false],
    // A statement the scan cannot name is not claimed as a read.
    ['', false],
  ])('reads %p as a read: %p', (sql, isRead) => {
    expect(isReadStatement(sql)).toBe(isRead);
  });
});

describe('the verb of a WITH statement', () => {
  test.each([
    ['WITH ledger AS (SELECT id FROM items) SELECT * FROM ledger', 'SELECT'],
    ['WITH ledger AS MATERIALIZED (SELECT id FROM items) SELECT * FROM ledger', 'SELECT'],
    ['WITH RECURSIVE tree(id) AS (SELECT id FROM t) SELECT * FROM tree', 'SELECT'],
    [
      `WITH RECURSIVE tree(id) AS (
         SELECT id FROM t WHERE parent IS NULL
         UNION SELECT c.id FROM t c JOIN tree p ON c.parent = p.id
       ) INSERT INTO copied (value) SELECT CAST(id AS TEXT) FROM tree`,
      'INSERT',
    ],
    [
      'WITH a AS (SELECT 1 AS n), b AS (SELECT n FROM a) INSERT INTO t (a) SELECT n FROM b',
      'INSERT',
    ],
    // Column lists, quoted parentheses, comments, and a doubled quote inside a body.
    [
      `WITH a(col) AS (SELECT '(' AS p), b AS (SELECT /* ) */ 'it''s' AS q FROM t)
       SELECT * FROM a, b`,
      'SELECT',
    ],
    // The word a write would use, inside a CTE body, does not make the statement a write.
    ["WITH a AS (SELECT 'INSERT INTO t' AS note) SELECT note FROM a", 'SELECT'],
  ])('reads %# as %p', (sql, verb) => {
    expect(statementVerb(sql)).toBe(verb);
  });

  test.each([
    ['WITH ledger AS (SELECT id FROM items) SELECT * FROM ledger', true],
    ['WITH ledger AS MATERIALIZED (SELECT id FROM items) SELECT * FROM ledger', true],
    [
      'WITH RECURSIVE tree(id) AS (SELECT id FROM t) INSERT INTO copied (value) SELECT id FROM tree',
      false,
    ],
    ['WITH a AS (SELECT 1), b AS (SELECT 2) DELETE FROM t', false],
    // Unterminated quoted text swallows the rest, so nothing after it names a verb.
    ["WITH a AS (SELECT 'x) INSERT INTO t", false],
  ])('reads %# as a read: %p', (sql, isRead) => {
    expect(isReadStatement(sql)).toBe(isRead);
  });
});

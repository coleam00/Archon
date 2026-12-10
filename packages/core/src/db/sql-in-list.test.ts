import { describe, expect, test } from 'bun:test';
import { sqlInList } from './sql-in-list';

describe('sqlInList', () => {
  test('numbers placeholders after the params already bound', () => {
    const params: unknown[] = ['a'];
    expect(sqlInList(params, ['x', 'y'])).toBe('$2, $3');
    expect(params).toEqual(['a', 'x', 'y']);
  });
});

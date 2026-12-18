import { describe, expect, test } from 'bun:test';
import { shellWord } from './shell-word';

describe('shellWord', () => {
  test('POSIX: bare when safe, single-quoted otherwise', () => {
    expect(shellWord('abc-1.json', 'linux')).toBe('abc-1.json');
    expect(shellWord('a,b@c', 'darwin')).toBe('a,b@c');
    expect(shellWord('/tmp/a b', 'linux')).toBe(`'/tmp/a b'`);
    expect(shellWord("it's", 'linux')).toBe(`'it'\\''s'`);
  });

  test('Windows: bare when safe, a PowerShell literal otherwise', () => {
    expect(shellWord('D:\\a\\_temp\\x\\timer.config', 'win32')).toBe(
      'D:\\a\\_temp\\x\\timer.config'
    );
    expect(shellWord('issue-9', 'win32')).toBe('issue-9');
    expect(shellWord('D:\\a b\\c.json', 'win32')).toBe("'D:\\a b\\c.json'");
    expect(shellWord("C:\\it's\\$team", 'win32')).toBe("'C:\\it''s\\$team'");
    expect(shellWord('a,b', 'win32')).toBe("'a,b'");
    expect(shellWord('@x', 'win32')).toBe("'@x'");
    expect(shellWord('x@y', 'win32')).toBe('x@y');
  });
});

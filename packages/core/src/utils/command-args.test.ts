import { describe, test, expect } from 'bun:test';
import { parseSlashCommand, quoteCommandArg } from './command-args';

describe('parseSlashCommand', () => {
  test('parses the exact multiword detach name as one argument', () => {
    expect(parseSlashCommand('/detach-project "My App"')).toEqual({
      command: 'detach-project',
      args: ['My App'],
    });
  });

  test('should extract command and args from /clone command', () => {
    const result = parseSlashCommand('/clone https://github.com/user/repo');
    expect(result.command).toBe('clone');
    expect(result.args).toEqual(['https://github.com/user/repo']);
  });

  test('should handle commands without args', () => {
    const result = parseSlashCommand('/help');
    expect(result.command).toBe('help');
    expect(result.args).toEqual([]);
  });

  test('should handle /setcwd with path containing spaces', () => {
    const result = parseSlashCommand('/setcwd /workspace/my repo');
    expect(result.command).toBe('setcwd');
    expect(result.args).toEqual(['/workspace/my', 'repo']);
  });

  test('parses a quoteCommandArg value back to the same string', () => {
    const name = 'Bob"s \\Ops';
    const result = parseSlashCommand(`/update-project ${quoteCommandArg(name)} /new/path`);
    expect(result.args).toEqual([name, '/new/path']);
  });

  test('should handle command with multiple spaces', () => {
    const result = parseSlashCommand('/clone   https://github.com/user/repo  ');
    expect(result.command).toBe('clone');
    expect(result.args).toEqual(['https://github.com/user/repo']);
  });

  test('should parse quoted arguments', () => {
    const result = parseSlashCommand('/command-invoke plan "Add dark mode"');
    expect(result.command).toBe('command-invoke');
    expect(result.args).toEqual(['plan', 'Add dark mode']);
  });

  test('should parse mixed quoted and unquoted args', () => {
    const result = parseSlashCommand('/command-set test .test.md "Task: $1"');
    expect(result.command).toBe('command-set');
    expect(result.args).toEqual(['test', '.test.md', 'Task: $1']);
  });

  test('should handle single quotes', () => {
    const result = parseSlashCommand("/command-invoke plan 'Add dark mode'");
    expect(result.command).toBe('command-invoke');
    expect(result.args).toEqual(['plan', 'Add dark mode']);
  });

  test('should handle multiple quoted arguments', () => {
    const result = parseSlashCommand('/command-invoke test "first arg" "second arg" "third arg"');
    expect(result.command).toBe('command-invoke');
    expect(result.args).toEqual(['test', 'first arg', 'second arg', 'third arg']);
  });

  test('should handle mixed quoted and unquoted with spaces', () => {
    const result = parseSlashCommand('/command-invoke plan "Add feature X" --flag value');
    expect(result.command).toBe('command-invoke');
    expect(result.args).toEqual(['plan', 'Add feature X', '--flag', 'value']);
  });

  test('should handle empty quoted string', () => {
    const result = parseSlashCommand('/command-invoke plan ""');
    expect(result.command).toBe('command-invoke');
    expect(result.args).toEqual(['plan', '']);
  });

  test('should unescape quoted workflow suggestions', () => {
    const result = parseSlashCommand(
      '/workflow run test --force "fix \\\\ path \\"quoted\\" \\`tick\\`"'
    );
    expect(result.command).toBe('workflow');
    expect(result.args).toEqual(['run', 'test', '--force', 'fix \\ path "quoted" `tick`']);
  });

  test('should unescape single quoted strings', () => {
    const result = parseSlashCommand("/command-invoke plan 'it\\'s \\\\ ready'");
    expect(result.command).toBe('command-invoke');
    expect(result.args).toEqual(['plan', "it's \\ ready"]);
  });

  test('should return empty command for non-slash-prefixed input (Windows Git Bash path expansion)', () => {
    const result = parseSlashCommand('C:/Program Files/Git/status');
    expect(result.command).toBe('');
    expect(result.args).toEqual([]);
  });

  test('should return empty command for plain word without slash', () => {
    const result = parseSlashCommand('status');
    expect(result.command).toBe('');
    expect(result.args).toEqual([]);
  });
});

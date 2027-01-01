import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { nestedSessionMarkerKeys, stripCwdEnv } from './strip-cwd-env';
import { removeTempTree } from './test-utils';

describe('stripCwdEnv', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'archon-strip-cwd-env-test-'));

  beforeEach(() => {
    mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.TEST_STRIP_KEY;
    delete process.env.TEST_STRIP_KEY2;
    delete process.env.TEST_STRIP_KEY_A;
    delete process.env.TEST_STRIP_KEY_B;
    // Clean up nested-session marker test keys
    delete process.env.CLAUDECODE;
    delete process.env.CLAUDE_CODE_ENTRYPOINT;
    delete process.env.CLAUDE_CODE_EXECPATH;
    delete process.env.CLAUDE_CODE_NO_FLICKER;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.CLAUDE_CODE_USE_BEDROCK;
    delete process.env.CLAUDE_CODE_USE_VERTEX;
    delete process.env.NODE_OPTIONS;
    delete process.env.VSCODE_INSPECTOR_OPTIONS;
    delete process.env.BUN_INSPECT;
    delete process.env.BUN_INSPECT_NOTIFY;
  });

  it('strips keys from single .env file', () => {
    writeFileSync(join(tmpDir, '.env'), 'TEST_STRIP_KEY=leaked\n');
    process.env.TEST_STRIP_KEY = 'leaked';
    stripCwdEnv(tmpDir);
    expect(process.env.TEST_STRIP_KEY).toBeUndefined();
  });

  it('strips keys from all four Bun-auto-loaded files', () => {
    for (const f of ['.env', '.env.local', '.env.development', '.env.production']) {
      writeFileSync(join(tmpDir, f), 'TEST_STRIP_KEY=leaked\n');
    }
    process.env.TEST_STRIP_KEY = 'leaked';
    stripCwdEnv(tmpDir);
    expect(process.env.TEST_STRIP_KEY).toBeUndefined();
  });

  it('does nothing when no CWD .env files exist', () => {
    process.env.TEST_STRIP_KEY = 'safe';
    stripCwdEnv(tmpDir);
    expect(process.env.TEST_STRIP_KEY).toBe('safe');
  });

  it('preserves keys not in CWD .env files', () => {
    writeFileSync(join(tmpDir, '.env'), 'TEST_STRIP_KEY=leaked\n');
    process.env.TEST_STRIP_KEY = 'leaked';
    process.env.TEST_STRIP_KEY2 = 'preserved';
    stripCwdEnv(tmpDir);
    expect(process.env.TEST_STRIP_KEY).toBeUndefined();
    expect(process.env.TEST_STRIP_KEY2).toBe('preserved');
  });

  it('tolerates malformed .env lines', () => {
    writeFileSync(join(tmpDir, '.env'), 'NOTAKEYVALUE\nTEST_STRIP_KEY=leaked\n');
    process.env.TEST_STRIP_KEY = 'leaked';
    stripCwdEnv(tmpDir);
    expect(process.env.TEST_STRIP_KEY).toBeUndefined();
  });

  it('does not delete key if it was not in process.env (no-op)', () => {
    writeFileSync(join(tmpDir, '.env'), 'TEST_STRIP_KEY=parsed\n');
    // Do NOT set process.env.TEST_STRIP_KEY — simulate key parsed but not auto-loaded
    stripCwdEnv(tmpDir);
    expect(process.env.TEST_STRIP_KEY).toBeUndefined(); // still undefined, no error
  });

  it('strips distinct keys from different .env files', () => {
    writeFileSync(join(tmpDir, '.env'), 'TEST_STRIP_KEY_A=leaked\n');
    writeFileSync(join(tmpDir, '.env.local'), 'TEST_STRIP_KEY_B=leaked\n');
    process.env.TEST_STRIP_KEY_A = 'leaked';
    process.env.TEST_STRIP_KEY_B = 'leaked';
    stripCwdEnv(tmpDir);
    expect(process.env.TEST_STRIP_KEY_A).toBeUndefined();
    expect(process.env.TEST_STRIP_KEY_B).toBeUndefined();
  });
});

describe('stripCwdEnv — what it reports', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'archon-strip-cwd-env-log-test-'));
  let stderrSpy: ReturnType<typeof spyOn>;
  let stderrWrites: string[];

  beforeEach(() => {
    mkdirSync(tmpDir, { recursive: true });
    stderrWrites = [];
    stderrSpy = spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderrWrites.push(typeof chunk === 'string' ? chunk : String(chunk));
      return true;
    });
  });

  afterEach(() => {
    stderrSpy.mockRestore();
    rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.TEST_STRIP_LOG_A;
    delete process.env.TEST_STRIP_LOG_B;
    delete process.env.TEST_STRIP_LOG_C;
  });

  it('strips the keys without writing to stderr', () => {
    writeFileSync(join(tmpDir, '.env'), 'TEST_STRIP_LOG_A=leaked\n');
    process.env.TEST_STRIP_LOG_A = 'leaked';
    stripCwdEnv(tmpDir);
    expect(process.env.TEST_STRIP_LOG_A).toBeUndefined();
    expect(stderrWrites).toEqual([]);
  });

  it('returns the files and sorted key names it stripped, never values', () => {
    writeFileSync(join(tmpDir, '.env'), 'TEST_STRIP_LOG_B=value-b\nTEST_STRIP_LOG_A=value-a\n');
    writeFileSync(
      join(tmpDir, '.env.local'),
      'TEST_STRIP_LOG_A=value-c\nTEST_STRIP_LOG_C=value-d\n'
    );
    expect(stripCwdEnv(tmpDir)).toEqual({
      cwd: tmpDir,
      files: ['.env', '.env.local'],
      keys: ['TEST_STRIP_LOG_A', 'TEST_STRIP_LOG_B', 'TEST_STRIP_LOG_C'],
      installKeys: [],
      telemetryKeys: [],
    });
  });

  it('keeps the install-only keys the files name and reports them apart', () => {
    const installEnv = {
      ARCHON_HOME: process.env.ARCHON_HOME,
      GITHUB_APP_ID: process.env.GITHUB_APP_ID,
      PATH: process.env.PATH,
    };
    writeFileSync(
      join(tmpDir, '.env'),
      'ARCHON_HOME=/repo-home\nGITHUB_APP_ID=2222\nPATH=/repo-bin\nTEST_STRIP_LOG_A=leaked\n'
    );
    process.env.ARCHON_HOME = '/exported-home';
    process.env.GITHUB_APP_ID = '1111';
    process.env.TEST_STRIP_LOG_A = 'leaked';
    try {
      expect(stripCwdEnv(tmpDir)).toEqual({
        cwd: tmpDir,
        files: ['.env'],
        keys: ['TEST_STRIP_LOG_A'],
        installKeys: ['ARCHON_HOME', 'GITHUB_APP_ID', 'PATH'],
        telemetryKeys: [],
      });
      expect(process.env.TEST_STRIP_LOG_A).toBeUndefined();
      expect(process.env.ARCHON_HOME).toBe('/exported-home');
      expect(process.env.GITHUB_APP_ID).toBe('1111');
      expect(process.env.PATH).toBe(installEnv.PATH);
    } finally {
      for (const [key, value] of Object.entries(installEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe('stripCwdEnv — nested Claude Code marker stripping', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'archon-strip-markers-test-'));

  beforeEach(() => {
    mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.CLAUDECODE;
    delete process.env.CLAUDE_CODE_ENTRYPOINT;
    delete process.env.CLAUDE_CODE_EXECPATH;
    delete process.env.CLAUDE_CODE_NO_FLICKER;
    delete process.env.CLAUDE_CODE_HIDE_ACCOUNT_INFO;
    delete process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.CLAUDE_CODE_USE_BEDROCK;
    delete process.env.CLAUDE_CODE_USE_VERTEX;
    delete process.env.NODE_OPTIONS;
    delete process.env.VSCODE_INSPECTOR_OPTIONS;
    delete process.env.BUN_INSPECT;
    delete process.env.BUN_INSPECT_NOTIFY;
  });

  it('strips CLAUDECODE from process.env', () => {
    process.env.CLAUDECODE = '1';
    stripCwdEnv(tmpDir);
    expect(process.env.CLAUDECODE).toBeUndefined();
  });

  it('strips CLAUDE_CODE_* session markers', () => {
    process.env.CLAUDE_CODE_ENTRYPOINT = 'cli';
    process.env.CLAUDE_CODE_EXECPATH = '/usr/local/bin/claude';
    process.env.CLAUDE_CODE_NO_FLICKER = '1';
    process.env.CLAUDE_CODE_HIDE_ACCOUNT_INFO = '1';
    process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = '1';
    stripCwdEnv(tmpDir);
    expect(process.env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
    expect(process.env.CLAUDE_CODE_EXECPATH).toBeUndefined();
    expect(process.env.CLAUDE_CODE_NO_FLICKER).toBeUndefined();
    expect(process.env.CLAUDE_CODE_HIDE_ACCOUNT_INFO).toBeUndefined();
    expect(process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS).toBeUndefined();
  });

  it('preserves CLAUDE_CODE_* auth vars', () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'sk-ant-oat01-secret';
    process.env.CLAUDE_CODE_USE_BEDROCK = '1';
    process.env.CLAUDE_CODE_USE_VERTEX = '1';
    stripCwdEnv(tmpDir);
    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('sk-ant-oat01-secret');
    expect(process.env.CLAUDE_CODE_USE_BEDROCK).toBe('1');
    expect(process.env.CLAUDE_CODE_USE_VERTEX).toBe('1');
  });

  it('selects the session markers and leaves the auth vars', () => {
    const keys = nestedSessionMarkerKeys({
      CLAUDECODE: '1',
      CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
      CLAUDE_CODE_SESSION_ID: 'x',
      CLAUDE_CODE_OAUTH_TOKEN: 't',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_USE_VERTEX: '1',
      CLAUDE_CODE_USE_FOUNDRY: '1',
      CLAUDE_CODE_USE_MANTLE: '1',
      CLAUDE_CODE_USE_ANTHROPIC_AWS: '1',
      CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: '1',
      CLAUDE_CODE_API_KEY_HELPER_FD: '3',
      CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '4',
      PATH: '/bin',
    });
    expect(keys.sort()).toEqual([
      'CLAUDECODE',
      'CLAUDE_CODE_API_KEY_HELPER_FD',
      'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
      'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
      'CLAUDE_CODE_SESSION_ID',
    ]);
  });

  it('strips NODE_OPTIONS and VSCODE_INSPECTOR_OPTIONS', () => {
    process.env.NODE_OPTIONS = '--inspect';
    process.env.VSCODE_INSPECTOR_OPTIONS = '{"port":9229}';
    stripCwdEnv(tmpDir);
    expect(process.env.NODE_OPTIONS).toBeUndefined();
    expect(process.env.VSCODE_INSPECTOR_OPTIONS).toBeUndefined();
  });

  it('strips BUN_INSPECT* vars injected by IDE Bun debuggers', () => {
    process.env.BUN_INSPECT = 'ws://127.0.0.1:6499/uuid?wait=1';
    process.env.BUN_INSPECT_NOTIFY = 'http://127.0.0.1:6500';
    stripCwdEnv(tmpDir);
    expect(process.env.BUN_INSPECT).toBeUndefined();
    expect(process.env.BUN_INSPECT_NOTIFY).toBeUndefined();
  });

  it('handles combined CWD .env + nested session markers in one call', () => {
    writeFileSync(join(tmpDir, '.env'), 'TEST_STRIP_KEY=leaked\n');
    process.env.TEST_STRIP_KEY = 'leaked';
    process.env.CLAUDECODE = '1';
    process.env.CLAUDE_CODE_ENTRYPOINT = 'cli';
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'keep-me';
    stripCwdEnv(tmpDir);
    expect(process.env.TEST_STRIP_KEY).toBeUndefined();
    expect(process.env.CLAUDECODE).toBeUndefined();
    expect(process.env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('keep-me');
  });
});

describe('strip-cwd-env-boot in a fresh process', () => {
  // The process start is the subject: the logger reads LOG_LEVEL once, when it loads, so
  // the boot strip must run before anything it imports loads the logger.
  it("strips a root .env's LOG_LEVEL before the logger reads it", async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-strip-boot-'));
    try {
      writeFileSync(join(root, '.env'), 'LOG_LEVEL=trace\n');
      const probe = join(root, 'probe.ts');
      const url = (file: string): string => pathToFileURL(join(import.meta.dir, file)).href;
      writeFileSync(
        probe,
        `import '${url('strip-cwd-env-boot.ts')}';\n` +
          `import { getLogLevel } from '${url('logger.ts')}';\n` +
          'process.stdout.write(JSON.stringify({ env: process.env.LOG_LEVEL ?? null, level: getLogLevel() }));\n'
      );
      // LOG_LEVEL is deleted, not blanked, so Bun loads it from the root .env as it
      // would for a user's checkout.
      const env: NodeJS.ProcessEnv = { ...process.env, ARCHON_HOME: join(root, 'home') };
      delete env.LOG_LEVEL;
      const result = spawnSync(process.execPath, [probe], { cwd: root, encoding: 'utf8', env });
      expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
      expect(JSON.parse(result.stdout)).toEqual({ env: null, level: 'info' });
    } finally {
      await removeTempTree(root);
    }
  });
});

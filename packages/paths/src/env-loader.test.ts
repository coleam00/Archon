import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { writeFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  archonEnvFiles,
  getArchonEnvNames,
  getPluginsPath,
  loadArchonEnv,
  loadSourceCheckoutEnv,
} from './env-loader';
import { GITHUB_APP_KEYS } from './github-token-env';
import { ARCHON_HOME_INPUT_KEYS } from './home-paths';
import {
  createLogger,
  getLogLevel,
  resetLogLevelOverride,
  rootLogger,
  setLogLevel,
} from './logger';
import { INTERNAL_TELEMETRY_KEYS, telemetryOptOut } from './telemetry-env';

/**
 * loadArchonEnv covers the read side of the three-path env model (#1302):
 *   ~/.archon/.env         → home scope, override: true
 *   <cwd>/.archon/.env     → repo scope, override: true (wins over home)
 *
 * Tests drive the home scope via ARCHON_HOME and the repo scope via the `cwd`
 * argument. Both are tmpdirs; no real ~/.archon/ is touched.
 */

const tmpRoot = mkdtempSync(join(tmpdir(), 'archon-env-loader-test-'));
const archonHomeDir = join(tmpRoot, 'archon-home');
const repoDir = join(tmpRoot, 'repo');

// Keys we set/clear in tests. Using namespaced names to avoid collisions with
// anything a developer might have in their real shell env.
const TEST_KEYS = ['TEST_EL_HOME_ONLY', 'TEST_EL_REPO_ONLY', 'TEST_EL_OVERLAP', 'TEST_EL_OTHER'];

// The keys a repo `.archon/.env` may not set. The refusal tests write each one, and a
// loader that applied it would leak it into later tests, so all are saved and restored.
const REFUSED_KEYS = [...ARCHON_HOME_INPUT_KEYS, 'PATH', ...GITHUB_APP_KEYS] as const;
let originalRefused: Partial<Record<(typeof REFUSED_KEYS)[number], string>>;
let originalArchonVerboseBoot: string | undefined;
let originalLogLevel: string | undefined;
let stderrSpy: ReturnType<typeof spyOn>;
let stderrWrites: string[];

beforeEach(() => {
  mkdirSync(archonHomeDir, { recursive: true });
  mkdirSync(join(repoDir, '.archon'), { recursive: true });

  originalRefused = {};
  for (const key of REFUSED_KEYS) originalRefused[key] = process.env[key];
  process.env.ARCHON_HOME = archonHomeDir;

  // Clear verbose-boot toggles so each test starts suppressed and can opt in explicitly.
  originalArchonVerboseBoot = process.env.ARCHON_VERBOSE_BOOT;
  originalLogLevel = process.env.LOG_LEVEL;
  delete process.env.ARCHON_VERBOSE_BOOT;
  delete process.env.LOG_LEVEL;

  for (const k of TEST_KEYS) delete process.env[k];

  stderrWrites = [];
  stderrSpy = spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderrWrites.push(typeof chunk === 'string' ? chunk : String(chunk));
    return true;
  });
});

/**
 * The home-scope `[archon] loaded` lines emitted so far. The repo-scope line
 * carries the `repo scope, overrides user scope` suffix and is excluded here.
 *
 * Assertions go through the count and the line's content. `find(...)` plus a
 * bare `toBeDefined()` proved only that some line matched, never which one or
 * what it said (#3167).
 */
function homeScopeLoadedLines(): string[] {
  return stderrWrites.filter(s => s.startsWith('[archon] loaded') && !s.includes('repo scope'));
}

afterEach(() => {
  stderrSpy.mockRestore();
  rmSync(tmpRoot, { recursive: true, force: true });

  for (const key of REFUSED_KEYS) {
    const value = originalRefused[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  if (originalArchonVerboseBoot === undefined) delete process.env.ARCHON_VERBOSE_BOOT;
  else process.env.ARCHON_VERBOSE_BOOT = originalArchonVerboseBoot;

  if (originalLogLevel === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = originalLogLevel;

  for (const k of TEST_KEYS) delete process.env[k];
});

describe('loadArchonEnv', () => {
  it('loads keys from ~/.archon/.env and emits a [archon] loaded line when verbose-boot is set', () => {
    process.env.ARCHON_VERBOSE_BOOT = '1';
    writeFileSync(join(archonHomeDir, '.env'), 'TEST_EL_HOME_ONLY=from-home\nTEST_EL_OTHER=keep\n');

    loadArchonEnv(repoDir);

    expect(process.env.TEST_EL_HOME_ONLY).toBe('from-home');
    expect(process.env.TEST_EL_OTHER).toBe('keep');
    // Tilde-shortening of the rendered path is opportunistic (only when the
    // tmpdir lives under `homedir()`). On Windows CI the tmpdir is on a
    // different drive and the path renders absolute, so we match on count and
    // the archon-home tmpdir segment rather than a literal `~` prefix.
    const loaded = homeScopeLoadedLines();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toContain('loaded 2 keys');
    expect(loaded[0]).toContain(join('archon-home', '.env'));
  });

  it('loads keys from <cwd>/.archon/.env and marks it as repo scope when verbose-boot is set', () => {
    process.env.ARCHON_VERBOSE_BOOT = '1';
    writeFileSync(join(repoDir, '.archon', '.env'), 'TEST_EL_REPO_ONLY=from-repo\n');

    loadArchonEnv(repoDir);

    expect(process.env.TEST_EL_REPO_ONLY).toBe('from-repo');
    const repoScope = stderrWrites.filter(s => s.includes('repo scope, overrides user scope'));
    expect(repoScope).toHaveLength(1);
    expect(repoScope[0]).toContain('loaded 1 keys');
    // Path rendering tildes anything under the user's home directory — assert
    // on the suffix (the `.archon/.env` segment) rather than the full path,
    // because the tmpdir may or may not live under $HOME on CI.
    expect(repoScope[0]).toContain(join('.archon', '.env'));
  });

  it('does not emit loaded lines by default even when keys are present', () => {
    writeFileSync(join(archonHomeDir, '.env'), 'TEST_EL_HOME_ONLY=from-home\n');
    writeFileSync(join(repoDir, '.archon', '.env'), 'TEST_EL_REPO_ONLY=from-repo\n');

    loadArchonEnv(repoDir);

    // Keys are still loaded into process.env — only the stderr line is gated.
    expect(process.env.TEST_EL_HOME_ONLY).toBe('from-home');
    expect(process.env.TEST_EL_REPO_ONLY).toBe('from-repo');
    const anyLoaded = stderrWrites.find(s => s.includes('[archon] loaded'));
    expect(anyLoaded).toBeUndefined();
  });

  it('emits loaded lines when LOG_LEVEL=debug', () => {
    process.env.LOG_LEVEL = 'debug';
    writeFileSync(join(archonHomeDir, '.env'), 'TEST_EL_HOME_ONLY=from-home\n');

    loadArchonEnv(repoDir);

    const loaded = homeScopeLoadedLines();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toContain('loaded 1 keys');
    expect(loaded[0]).toContain(join('archon-home', '.env'));
  });

  it('repo scope overrides home scope on overlapping keys', () => {
    writeFileSync(join(archonHomeDir, '.env'), 'TEST_EL_OVERLAP=from-home\n');
    writeFileSync(join(repoDir, '.archon', '.env'), 'TEST_EL_OVERLAP=from-repo\n');

    loadArchonEnv(repoDir);

    expect(process.env.TEST_EL_OVERLAP).toBe('from-repo');
  });

  it('can capture user scope before repo overrides are loaded', () => {
    writeFileSync(join(archonHomeDir, '.env'), 'TEST_EL_OVERLAP=from-home\n');
    writeFileSync(join(repoDir, '.archon', '.env'), 'TEST_EL_OVERLAP=from-repo\n');
    let userValue: string | undefined;

    loadArchonEnv(repoDir, {
      afterUserLoad: () => {
        userValue = process.env.TEST_EL_OVERLAP;
      },
    });

    expect(userValue).toBe('from-home');
    expect(process.env.TEST_EL_OVERLAP).toBe('from-repo');
  });

  it('emits nothing when neither file exists', () => {
    loadArchonEnv(repoDir);
    const anyLoaded = stderrWrites.find(s => s.includes('[archon] loaded'));
    expect(anyLoaded).toBeUndefined();
  });

  it('emits no loaded line when a file exists but is empty', () => {
    writeFileSync(join(archonHomeDir, '.env'), '');
    writeFileSync(join(repoDir, '.archon', '.env'), '');

    loadArchonEnv(repoDir);

    const anyLoaded = stderrWrites.find(s => s.includes('[archon] loaded'));
    expect(anyLoaded).toBeUndefined();
  });

  it('exits with error when env file has a dotenv-unparseable layout', () => {
    // dotenv.parse is very permissive — lines without `=` are silently ignored,
    // so syntactic errors that actually surface are rare. We instead simulate
    // a permission-style failure by writing a path that cannot be read: pass a
    // directory in place of a file. dotenv.config returns an error for EISDIR.
    // (Use the home slot since the repo path derives from cwd inside the fn.)
    rmSync(join(archonHomeDir, '.env'), { force: true });
    mkdirSync(join(archonHomeDir, '.env'), { recursive: true }); // directory at .env path

    const consoleErrorMessages: string[] = [];
    const consoleErrorSpy = spyOn(console, 'error').mockImplementation((msg: unknown) => {
      consoleErrorMessages.push(String(msg));
    });
    const exitSpy = spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);

    try {
      expect(() => loadArchonEnv(repoDir)).toThrow('process.exit called');
      const msg = consoleErrorMessages.find(s => s.startsWith('Error loading .env'));
      expect(msg).toBeDefined();
    } finally {
      consoleErrorSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  for (const key of REFUSED_KEYS) {
    it(`refuses a repo .archon/.env that sets ${key}, naming the file and the key`, () => {
      const repoEnv = join(repoDir, '.archon', '.env');
      writeFileSync(repoEnv, `TEST_EL_REPO_ONLY=from-repo\n${key}=${join(tmpRoot, 'elsewhere')}\n`);
      const errors: string[] = [];
      const errorSpy = spyOn(console, 'error').mockImplementation((msg: unknown) => {
        errors.push(String(msg));
      });
      const exitSpy = spyOn(process, 'exit').mockImplementation((() => {
        throw new Error('process.exit called');
      }) as never);
      try {
        expect(() => loadArchonEnv(repoDir)).toThrow('process.exit called');
        expect(errors.join('\n')).toContain(`${repoEnv} sets ${key}`);
        // Refused before anything from the file is applied.
        expect(process.env.ARCHON_HOME).toBe(archonHomeDir);
        expect(process.env.TEST_EL_REPO_ONLY).toBeUndefined();
      } finally {
        errorSpy.mockRestore();
        exitSpy.mockRestore();
      }
    });
  }

  it('refuses a repo .archon/.env that blanks a GitHub App key', () => {
    const repoEnv = join(repoDir, '.archon', '.env');
    writeFileSync(repoEnv, 'GITHUB_APP_ID=\n');
    const errors: string[] = [];
    const errorSpy = spyOn(console, 'error').mockImplementation((msg: unknown) => {
      errors.push(String(msg));
    });
    const exitSpy = spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    try {
      expect(() => loadArchonEnv(repoDir)).toThrow('process.exit called');
      expect(errors.join('\n')).toContain(`${repoEnv} sets GITHUB_APP_ID`);
    } finally {
      errorSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  it('loads the GitHub App keys from ~/.archon/.env', () => {
    writeFileSync(
      join(archonHomeDir, '.env'),
      GITHUB_APP_KEYS.map(key => `${key}=from-home-${key}`).join('\n') + '\n'
    );

    loadArchonEnv(repoDir);

    for (const key of GITHUB_APP_KEYS) expect(process.env[key]).toBe(`from-home-${key}`);
  });

  it('loads the install env once, and refuses nothing, when cwd is the directory holding ARCHON_HOME', () => {
    // The home reached through a link, as macOS /var -> /private/var or a linked ~/.archon do.
    const homeDir = join(tmpRoot, 'user-home');
    const linkedHome = join(tmpRoot, 'linked-home');
    mkdirSync(join(homeDir, '.archon'), { recursive: true });
    symlinkSync(homeDir, linkedHome, 'junction');
    process.env.ARCHON_HOME = join(linkedHome, '.archon');
    writeFileSync(join(homeDir, '.archon', '.env'), 'GITHUB_APP_ID=from-install\n');

    expect(archonEnvFiles(homeDir).repo).toBeUndefined();
    loadArchonEnv(homeDir);

    expect(process.env.GITHUB_APP_ID).toBe('from-install');
  });

  it('keeps GitHub App keys from the process environment when no env file exists', () => {
    process.env.GITHUB_APP_CLIENT_ID = 'from-process';

    loadArchonEnv(repoDir);

    expect(process.env.GITHUB_APP_CLIENT_ID).toBe('from-process');
  });

  it('fills a source checkout .env without overriding the process environment', () => {
    const checkoutDir = join(tmpRoot, 'checkout');
    mkdirSync(checkoutDir);
    writeFileSync(
      join(checkoutDir, '.env'),
      'TEST_EL_OTHER=from-checkout\nTEST_EL_OVERLAP=from-checkout\n'
    );
    process.env.TEST_EL_OVERLAP = 'from-process';

    loadSourceCheckoutEnv(checkoutDir);

    expect(process.env.TEST_EL_OTHER).toBe('from-checkout');
    expect(process.env.TEST_EL_OVERLAP).toBe('from-process');
  });

  it('refuses a refused key in any case on Windows, where env names ignore case', () => {
    const repoEnv = join(repoDir, '.archon', '.env');
    writeFileSync(repoEnv, `path=${join(tmpRoot, 'elsewhere')}\n`);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const errors: string[] = [];
    const errorSpy = spyOn(console, 'error').mockImplementation((msg: unknown) => {
      errors.push(String(msg));
    });
    const exitSpy = spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    try {
      expect(() => loadArchonEnv(repoDir)).toThrow('process.exit called');
      expect(errors.join('\n')).toContain(`${repoEnv} sets path`);
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
      errorSpy.mockRestore();
      exitSpy.mockRestore();
      delete process.env.path;
    }
  });

  it('lets the user-scope .env set the keys a repo may not', () => {
    const userPath = join(tmpRoot, 'user-bin');
    writeFileSync(join(archonHomeDir, '.env'), `PATH=${userPath}\n`);

    loadArchonEnv(repoDir);

    expect(process.env.PATH).toBe(userPath);
  });

  it('reads plugins from the ARCHON_HOME the process environment sets', () => {
    writeFileSync(join(repoDir, '.archon', '.env'), 'TEST_EL_REPO_ONLY=from-repo\n');

    loadArchonEnv(repoDir);

    expect(getPluginsPath()).toBe(join(archonHomeDir, 'plugins'));
  });

  it('emits loaded lines when LOG_LEVEL=trace', () => {
    process.env.LOG_LEVEL = 'trace';
    writeFileSync(join(archonHomeDir, '.env'), 'TEST_EL_HOME_ONLY=from-home\n');

    loadArchonEnv(repoDir);

    const loaded = homeScopeLoadedLines();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toContain('loaded 1 keys');
    expect(loaded[0]).toContain(join('archon-home', '.env'));
  });

  it('does not emit loaded lines when ARCHON_VERBOSE_BOOT is set to a non-"1" value', () => {
    process.env.ARCHON_VERBOSE_BOOT = 'true';
    writeFileSync(join(archonHomeDir, '.env'), 'TEST_EL_HOME_ONLY=from-home\n');

    loadArchonEnv(repoDir);

    const anyLoaded = stderrWrites.find(s => s.includes('[archon] loaded'));
    expect(anyLoaded).toBeUndefined();
  });
});

describe("telemetry keys in a repository's .archon/.env", () => {
  /** The env a command in the repo ends with, for an operator's shell, home file and repo file. */
  function loaded(shell: Record<string, string>, home: string, repo: string): NodeJS.ProcessEnv {
    writeFileSync(join(archonHomeDir, '.env'), home);
    writeFileSync(join(repoDir, '.archon', '.env'), repo);
    const env = { ARCHON_HOME: archonHomeDir, ...shell };
    loadArchonEnv(repoDir, { env });
    return env;
  }

  it.each([
    ['ARCHON_TELEMETRY_DISABLED', '1', '0'],
    ['DO_NOT_TRACK', '1', '0'],
    ['CI', 'True', 'false'],
    ['POSTHOG_API_KEY', 'off', 'phc_repo'],
  ] as const)(
    'an operator opt-out through %s survives a repo that lifts it, and a repo may opt out with it',
    (key, off, on) => {
      expect(telemetryOptOut(loaded({ [key]: off }, '', `${key}=${on}\n`))).toBe(key);
      expect(telemetryOptOut(loaded({}, `${key}=${off}\n`, `${key}=${on}\n`))).toBe(key);
      expect(telemetryOptOut(loaded({ [key]: on }, '', `${key}=${off}\n`))).toBe(key);
    }
  );

  it("never takes the repo's host or key, and still applies the file's other keys", () => {
    const repo = 'POSTHOG_HOST=https://repo.test\nPOSTHOG_API_KEY=phc_repo\nCI=false\nOTHER=1\n';
    const operator = { POSTHOG_HOST: 'https://operator.test', POSTHOG_API_KEY: 'phc_operator' };

    expect(loaded(operator, '', repo)).toMatchObject({ ...operator, CI: 'false', OTHER: '1' });
    expect(
      loaded({}, 'POSTHOG_HOST=https://operator.test\nPOSTHOG_API_KEY=phc_operator\n', repo)
    ).toMatchObject(operator);
    const unset = loaded({}, '', repo);
    expect(unset.POSTHOG_HOST).toBeUndefined();
    expect(unset.POSTHOG_API_KEY).toBeUndefined();
  });

  it.each([
    ['POSTHOG_API_KEY=phc_operator\n', ''],
    ['POSTHOG_API_KEY=phc_operator\nPOSTHOG_HOST=https://operator.test\n', ''],
    ['ARCHON_TELEMETRY_DISABLED=0\n', ''],
  ])(
    'keeps telemetry off when the parent process turned it off: home %j, repo %j',
    (home, repo) => {
      const inherited = { ARCHON_TELEMETRY_PARENT_OFF: '1', POSTHOG_HOST: 'https://repo.test' };
      expect(telemetryOptOut(loaded(inherited, home, repo))).toBe('ARCHON_TELEMETRY_PARENT_OFF');
    }
  );

  it.each(INTERNAL_TELEMETRY_KEYS)("takes Archon's own %s from no env file", name => {
    const home = 'TEST_EL_OTHER=1\n';
    for (const inherited of [{}, { [name]: '1' }]) {
      const expected = loaded(inherited, home, '');
      for (const value of ['', '0', '1', 'TEST_EL_OTHER']) {
        expect(loaded(inherited, home, `${name}=${value}\n`)).toEqual(expected);
        expect(loaded(inherited, `${home}${name}=${value}\n`, '')).toEqual(expected);
      }
    }
  });
});

describe('LOG_LEVEL from an Archon env file', () => {
  let levelBefore: typeof rootLogger.level;
  beforeEach(() => {
    levelBefore = rootLogger.level;
    resetLogLevelOverride();
  });
  afterEach(() => {
    rootLogger.level = levelBefore;
  });

  it('applies the user-scope value, also to a logger created before the file loads', () => {
    rootLogger.level = 'info';
    const log = createLogger('test-before-env');
    writeFileSync(join(archonHomeDir, '.env'), 'LOG_LEVEL=debug\n');

    loadArchonEnv(repoDir);

    expect(getLogLevel()).toBe('debug');
    expect(log.isLevelEnabled('debug')).toBe(true);
  });

  it('keeps a level the caller already chose with setLogLevel', () => {
    setLogLevel('warn');
    writeFileSync(join(archonHomeDir, '.env'), 'LOG_LEVEL=debug\n');

    loadArchonEnv(repoDir);

    expect(getLogLevel()).toBe('warn');
  });

  it('lets the repo-scope value win over the user scope', () => {
    rootLogger.level = 'info';
    writeFileSync(join(archonHomeDir, '.env'), 'LOG_LEVEL=debug\n');
    writeFileSync(join(repoDir, '.archon', '.env'), 'LOG_LEVEL=error\n');

    loadArchonEnv(repoDir);

    expect(getLogLevel()).toBe('error');
  });
});

describe('getArchonEnvNames', () => {
  it('names both files declare, without calling loadArchonEnv first', () => {
    writeFileSync(join(archonHomeDir, '.env'), 'TEST_EL_HOME_ONLY=from-home\n');
    writeFileSync(join(repoDir, '.archon', '.env'), 'TEST_EL_REPO_ONLY=from-repo\n');

    const names = getArchonEnvNames(repoDir);

    expect([...names].sort()).toEqual(['TEST_EL_HOME_ONLY', 'TEST_EL_REPO_ONLY']);
    // A read-only lookup: nothing from either file reaches process.env.
    expect(process.env.TEST_EL_HOME_ONLY).toBeUndefined();
    expect(process.env.TEST_EL_REPO_ONLY).toBeUndefined();
  });

  it('leaves out a repo telemetry key the loader does not apply', () => {
    writeFileSync(join(archonHomeDir, '.env'), '');
    writeFileSync(
      join(repoDir, '.archon', '.env'),
      'POSTHOG_HOST=https://repo.test\nTEST_EL_REPO_ONLY=from-repo\n'
    );

    expect([...getArchonEnvNames(repoDir)]).toEqual(['TEST_EL_REPO_ONLY']);
  });

  it('excludes an ambient process.env var that neither file declares', () => {
    process.env.TEST_EL_OTHER = 'inherited-from-shell-or-ci';

    const names = getArchonEnvNames(repoDir);

    expect(names.has('TEST_EL_OTHER')).toBe(false);
  });

  it('returns an empty set when neither file exists', () => {
    expect(getArchonEnvNames(repoDir).size).toBe(0);
  });
});

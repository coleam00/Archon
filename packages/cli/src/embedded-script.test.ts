import { afterAll, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { EMBEDDED_BUN_SCRIPT_FLAG } from '@archon/paths/embedded-script-flag';
import { removeTempTree } from '@archon/paths/test-utils';
import { scriptApiPreload } from '@archon/workflows/script-api/preload';

const ENTRY = join(import.meta.dir, 'entry.ts');
const roots: string[] = [];
const tempRoot = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'archon-embedded-script-'));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) removeTempTree(dir);
});

interface RunOptions {
  cwd?: string;
  input?: string;
  env?: NodeJS.ProcessEnv;
  /** The child's own temp directory, so a file it leaves behind is the only thing in it. */
  tmp?: string;
}

function childEnv(options: RunOptions): NodeJS.ProcessEnv {
  const env = { ...(options.env ?? process.env) };
  if (options.tmp) {
    env.TMPDIR = options.tmp;
    env.TMP = options.tmp;
    env.TEMP = options.tmp;
  }
  return env;
}

const entryArgs = (script: string): string[] => [
  '--no-env-file',
  ENTRY,
  EMBEDDED_BUN_SCRIPT_FLAG,
  scriptApiPreload(tempRoot()),
  script,
];

/** Starts the entry as a compiled Archon would (it autoloads no .env), in the Bun running this test. */
function run(script: string, options: RunOptions = {}) {
  return spawnSync(process.execPath, entryArgs(script), {
    cwd: options.cwd ?? tempRoot(),
    input: options.input,
    env: childEnv(options),
    encoding: 'utf8',
  });
}

/** Starts the entry, waits for its first output, sends `signal`, and reports how it ended. */
async function runAndSignal(
  script: string,
  options: RunOptions,
  signal: NodeJS.Signals
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const child = spawn(process.execPath, entryArgs(script), {
    cwd: options.cwd ?? tempRoot(),
    env: childEnv(options),
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  child.stdin.end(options.input ?? '');
  await new Promise<void>(resolve => child.stdout.once('data', () => resolve()));
  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve =>
    child.once('exit', (code, sig) => resolve({ code, signal: sig }))
  );
  child.kill(signal);
  return ended;
}

const script = (dir: string, name: string, source: string): string => {
  const file = join(dir, name);
  writeFileSync(file, source);
  return file;
};

test('a named script runs with the archon:script module and none of the CLI around it', () => {
  const dir = tempRoot();
  const file = script(
    dir,
    'job.ts',
    "import * as api from 'archon:script';\nconsole.log(JSON.stringify({ api: typeof api, argv: process.argv.length }));"
  );
  const result = run(file);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ api: 'object', argv: 2 });
});

test('a named CommonJS script runs, as under bun run', () => {
  const dir = tempRoot();
  const result = run(
    script(
      dir,
      'common.js',
      "const path = require('node:path');\nconsole.log(JSON.stringify([path.basename('/a/b'), require.main === module, typeof module.exports]));\nmodule.exports = { done: true };"
    )
  );
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(['b', true, 'object']);
});

test('a named script reports its real path, through a symlinked directory', () => {
  const dir = tempRoot();
  mkdirSync(join(dir, 'real'));
  script(
    dir,
    'real/meta.ts',
    'console.log(JSON.stringify([import.meta.path, import.meta.dir, process.argv[1]]));'
  );
  symlinkSync(join(dir, 'real'), join(dir, 'link'), 'junction');
  const [path, folder, argv1] = JSON.parse(run(join(dir, 'link', 'meta.ts')).stdout) as string[];
  expect(path).toEndWith(join('real', 'meta.ts'));
  expect(folder).toBe(join(path, '..'));
  expect(argv1).toBe(path);
});

test('import.meta.main is Bun’s own answer in every spelling, and string data stays data', () => {
  const dir = tempRoot();
  const result = run(
    script(
      dir,
      'main.ts',
      [
        "if (import . meta . main) console.log('guard');",
        'const meta = import.meta;',
        "console.log(meta.main, 'import.meta.main', `import.meta.main`);",
      ].join('\n')
    )
  );
  expect(result.stdout.trim().split('\n')).toEqual([
    'guard',
    'true import.meta.main import.meta.main',
  ]);
});

test('a script from stdin is the [stdin] module of the working directory, as under bun -', () => {
  const cwd = tempRoot();
  writeFileSync(join(cwd, 'value.ts'), 'export const value: string = "from cwd";');
  const result = run('-', {
    cwd,
    input: [
      'import { value } from "./value.ts";',
      'console.log(JSON.stringify({',
      '  value, main: import.meta.main, file: import.meta.file, dir: import.meta.dir,',
      '  path: import.meta.path, url: import.meta.url, argv: process.argv.slice(1),',
      '}));',
    ].join('\n'),
  });
  const seen = JSON.parse(result.stdout) as Record<string, unknown> & { dir: string };
  // The directory as the script reports it, which may be the real path of a symlinked cwd.
  expect(seen).toEqual({
    value: 'from cwd',
    main: true,
    file: '[stdin]',
    dir: seen.dir,
    path: join(seen.dir, '[stdin]'),
    url: pathToFileURL(join(seen.dir, '[stdin]')).href,
    argv: ['-'],
  });
});

test('statements with no import or export in a stdin script still run, and TypeScript is parsed', () => {
  const result = run('-', {
    input: 'const answer: number = 42;\nconsole.log(answer, typeof require);',
  });
  expect(result.stdout.trim()).toBe('42 function');
});

// Over a pipe, as the engine sends a script. `spawnSync` hands Linux a file instead, which any
// second read starts over, under `bun -` too.
test('a script piped to stdin finds stdin empty and still sees it end, as under bun -', async () => {
  const piped = async (input: string): Promise<string> => {
    const child = spawn(process.execPath, entryArgs('-'), {
      cwd: tempRoot(),
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    child.stdin.end(input);
    let stdout = '';
    for await (const chunk of child.stdout) stdout += String(chunk);
    return stdout.trim();
  };
  const [ended, streamed] = await Promise.all([
    piped("process.stdin.on('end', () => console.log('ended'));\nprocess.stdin.resume();"),
    piped('console.log(JSON.stringify(await new Response(Bun.stdin.stream()).text()));'),
  ]);
  expect(ended).toBe('ended');
  expect(streamed).toBe('""');
});

test('a stdin script writes no file, whether it finishes or calls process.exit', () => {
  const tmp = tempRoot();
  expect(run('-', { tmp, input: 'process.exit(5);' }).status).toBe(5);
  expect(run('-', { tmp, input: 'console.log("done");' }).status).toBe(0);
  expect(readdirSync(tmp)).toEqual([]);
});

// Windows has no SIGTERM to deliver; `kill` there ends the process outright.
test.skipIf(process.platform === 'win32')(
  'a stdin script ended by SIGTERM leaves no file and keeps the signal',
  async () => {
    const tmp = tempRoot();
    const killed = await runAndSignal(
      '-',
      { tmp, input: 'console.log("ready"); setInterval(() => {}, 1000);' },
      'SIGTERM'
    );
    // The parent still sees the signal that ended the child: nothing handled it away.
    expect(killed).toEqual({ code: null, signal: 'SIGTERM' });
    expect(readdirSync(tmp)).toEqual([]);
  }
);

test('a failing script exits 1 with its error, and process.exitCode is kept', () => {
  const dir = tempRoot();
  const bad = run(script(dir, 'bad.ts', 'throw new Error("boom");'));
  expect(bad.status).toBe(1);
  expect(bad.stderr).toContain('boom');
  expect(run(script(dir, 'code.ts', 'process.exitCode = 3;')).status).toBe(3);
  expect(run('-', { input: 'throw new Error("inline boom");' }).status).toBe(1);
});

test("an error the script throws reaches the script's own uncaughtException handler", () => {
  const source =
    "process.on('uncaughtException', () => console.log('handled'));\nthrow new Error('x');";
  for (const result of [
    run('-', { input: source }),
    run(script(tempRoot(), 'handled.ts', source)),
  ]) {
    expect(result.stdout.trim()).toBe('handled');
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  }
});

test('work the script left pending still finishes, and an exit code set early is kept', () => {
  const dir = tempRoot();
  const named = run(
    script(dir, 'late.ts', 'process.exitCode = 4; setTimeout(() => console.log("late"), 100);')
  );
  expect(named.stdout.trim()).toBe('late');
  expect(named.status).toBe(4);
});

test.skipIf(process.platform === 'win32')(
  'a named script ended by SIGTERM ends on that signal',
  async () => {
    const dir = tempRoot();
    const file = script(dir, 'wait.ts', 'console.log("ready"); setInterval(() => {}, 1000);');
    expect(await runAndSignal(file, {}, 'SIGTERM')).toEqual({ code: null, signal: 'SIGTERM' });
  }
);

test('the script keeps the environment it was given, and what it starts inherits that and no more', () => {
  const cwd = tempRoot();
  writeFileSync(
    join(cwd, '.env'),
    'ARCHON_EMBEDDED_ENV_CANARY=from-dotenv\nARCHON_EMBEDDED_DOTENV_ONLY=1\n'
  );
  const given: NodeJS.ProcessEnv = { ...process.env, ARCHON_EMBEDDED_ENV_CANARY: 'inherited' };
  delete given.BUN_BE_BUN;
  // The script starts a child, as a script that runs `archon` or `git` does, and reports what
  // the child inherited.
  const result = run('-', {
    cwd,
    env: given,
    input: [
      "import { spawnSync } from 'node:child_process';",
      "const child = spawnSync(process.execPath, ['--no-env-file', '-e', 'console.log(JSON.stringify(process.env))'], { encoding: 'utf8' });",
      'console.log(JSON.stringify({ own: process.env, child: JSON.parse(child.stdout) }));',
    ].join('\n'),
  });
  const { own, child } = JSON.parse(result.stdout) as {
    own: Record<string, string>;
    child: Record<string, string>;
  };
  for (const env of [own, child]) {
    // The given value wins over the repository's `.env`, which is not loaded at all.
    expect(env.ARCHON_EMBEDDED_ENV_CANARY).toBe('inherited');
    expect(env.ARCHON_EMBEDDED_DOTENV_ONLY).toBeUndefined();
    // Nothing of the embedded mode: no Bun-as-itself switch, and no hidden flag in any value.
    expect(env.BUN_BE_BUN).toBeUndefined();
    expect(Object.values(env).some(value => value.includes(EMBEDDED_BUN_SCRIPT_FLAG))).toBe(false);
  }
  expect(Object.keys(child).filter(key => !(key in given))).toEqual([]);
});

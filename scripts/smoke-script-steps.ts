/**
 * Smoke test: a compiled Archon runs `runtime: bun` script steps, inline and named, with no
 * `bun` on the PATH it and its children get, and neither `archon validate` nor `archon doctor`
 * reports `bun` missing. A step also starts a child from its own executable to show that the
 * mode that ran the step does not reach it: the child must be the Archon CLI, not Bun.
 *
 * Usage: smoke-script-steps.ts <archon binary>
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';

const cliFile = Bun.argv[2];
if (!cliFile) throw new Error('Usage: smoke-script-steps.ts <archon binary>');
const cli = resolve(cliFile);
chmodSync(cli, 0o755);

/** The PATH of this process without any directory that holds a `bun`. */
function pathWithoutBun(): { key: string; value: string } {
  const key = Object.keys(process.env).find(name => name.toUpperCase() === 'PATH') ?? 'PATH';
  const holdsBun = (dir: string): boolean =>
    ['bun', 'bun.exe', 'bunx', 'bunx.exe'].some(name => existsSync(join(dir, name)));
  const value = (process.env[key] ?? '')
    .split(delimiter)
    .filter(dir => dir !== '' && !holdsBun(dir))
    .join(delimiter);
  return { key, value };
}

const root = mkdtempSync(join(tmpdir(), 'archon-script-steps-smoke-'));
try {
  const project = join(root, 'project');
  mkdirSync(join(project, '.archon', 'workflows'), { recursive: true });
  mkdirSync(join(project, '.archon', 'scripts'), { recursive: true });
  // Each step reports what it saw to a file: its own module metadata, and what a child
  // started from this executable turned out to be.
  const report = (file: string): string =>
    [
      "import { spawnSync } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "const child = spawnSync(process.execPath, ['--version'], { encoding: 'utf8' });",
      `writeFileSync(${JSON.stringify(file)}, JSON.stringify({`,
      '  main: import.meta.main,',
      '  bunVersion: Bun.version,',
      '  childOutput: child.stdout.trim(),',
      '  modeInEnv: Object.keys(process.env).some(name => name.startsWith("BUN_BE")),',
      '}));',
    ].join('\n');
  writeFileSync(
    join(project, '.archon', 'workflows', 'script-step-smoke.yaml'),
    [
      'name: script-step-smoke',
      'description: One inline and one named bun script step, run by a compiled Archon with no bun on the PATH.',
      'nodes:',
      '  - id: inline',
      '    runtime: bun',
      '    script: |',
      ...report('inline.json')
        .split('\n')
        .map(line => `      ${line}`),
      '  - id: named',
      '    runtime: bun',
      '    script: named-step',
      '    depends_on: [inline]',
      '',
    ].join('\n')
  );
  writeFileSync(join(project, '.archon', 'scripts', 'named-step.ts'), report('named.json'));

  const { key, value } = pathWithoutBun();
  const env = {
    ...process.env,
    [key]: value,
    ARCHON_HOME: join(root, 'home'),
    DATABASE_URL: '',
    ARCHON_DOCKER: '',
    WORKSPACE_PATH: '',
    ARCHON_TELEMETRY_DISABLED: '1',
    DO_NOT_TRACK: '1',
  };
  if (Bun.which('bun', { PATH: value }) !== null)
    throw new Error('bun is still on the PATH the smoke test gives the binary');

  const archon = (args: string[]) => {
    const result = Bun.spawnSync([cli, ...args], { cwd: project, env, stdin: 'ignore' });
    return {
      status: result.exitCode,
      output: `${result.stdout.toString()}${result.stderr.toString()}`,
    };
  };

  // A run starts only in a registered project, and validate and doctor need the registration
  // too in a directory with no git.
  const added = archon(['project', 'add', '--path', project, '--folder', '--name', 'smoke']);
  if (added.status !== 0) throw new Error(`archon project add failed:\n${added.output}`);
  const ran = archon([
    'workflow',
    'run',
    '--workflow',
    'script-step-smoke',
    '--project',
    'smoke',
    '--no-worktree',
  ]);
  if (ran.status !== 0) throw new Error(`the workflow run failed:\n${ran.output}`);
  const validated = archon(['validate', 'workflows', 'script-step-smoke']);
  if (validated.status !== 0 || /Runtime 'bun'|bun.*not (found|available)/i.test(validated.output))
    throw new Error(`archon validate workflows did not pass cleanly:\n${validated.output}`);
  const doctor = archon(['doctor']);
  if (/`bun` was not found/.test(doctor.output))
    throw new Error(`archon doctor reports bun missing:\n${doctor.output}`);

  for (const file of ['inline.json', 'named.json']) {
    const path = join(project, file);
    if (!existsSync(path)) throw new Error(`${file} was not written; the step did not run`);
    const seen = JSON.parse(readFileSync(path, 'utf8')) as {
      main: boolean;
      bunVersion: string;
      childOutput: string;
      modeInEnv: boolean;
    };
    if (!seen.main) throw new Error(`${file}: import.meta.main was not true`);
    if (seen.modeInEnv) throw new Error(`${file}: a BUN_BE_* variable reached the script`);
    // A child of the binary that acted as Bun would print Bun's version.
    if (seen.childOutput === '' || seen.childOutput.includes(seen.bunVersion))
      throw new Error(`${file}: a child of the binary was not the Archon CLI: ${seen.childOutput}`);
  }
  console.log('script step smoke passed: inline and named bun steps ran with no bun on the PATH');
} finally {
  await removeTempTree(root);
}

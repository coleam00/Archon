// @archon-test-isolated
import { expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { archonCliInvocation } from '@archon/paths/cli-command';
import {
  GH_DOTCOM_TOKEN_KEYS,
  GH_ENTERPRISE_TOKEN_KEYS,
  GITHUB_APP_KEYS,
} from '@archon/paths/github-token-env';
import { trackTempRoots } from '@archon/paths/test-utils';

const track = trackTempRoots();
const agentShellCli = join(import.meta.dir, 'fixtures', 'workflow-cli-with-agent-shell.ts');

// The run's home is not ~/.archon, so this also proves an agent, whose ARCHON_HOME is blank,
// reaches that home through the carried ARCHON_INSTALL_HOME, by the shim and by the raw argv.
// The run's config env blanks ARCHON_HOME, which would name a second home ($HOME/.archon):
// every node still gets the engine's home, not one the run env resolves.
test.skipIf(process.platform === 'win32')(
  "agent and bash nodes reach the run's engine and home, not an archon earlier on PATH",
  async () => {
    const root = track(await mkdtemp(join(tmpdir(), 'host-cli-shim-')));
    const project = join(root, 'project');
    const home = join(root, 'home');
    const userHome = join(root, 'user');
    await mkdir(userHome);
    const runConfig = join(root, 'blank-home.yaml');
    await writeFile(runConfig, 'env:\n  ARCHON_HOME: ""\n');
    const wrongBin = join(root, 'wrong-bin');
    await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
    await mkdir(wrongBin);
    await writeFile(join(wrongBin, 'archon'), '#!/bin/sh\necho wrong-archon\n');
    await chmod(join(wrongBin, 'archon'), 0o755);
    // The provider lists Claude plugins before the session starts; an empty inventory
    // keeps the test off the host's Claude Code binary.
    const claude = join(root, 'claude');
    await writeFile(claude, "#!/bin/sh\necho '[]'\n");
    await chmod(claude, 0o755);
    await writeFile(
      join(project, '.archon', 'workflows', 'which-archon.yaml'),
      `name: which-archon
description: Agent and bash nodes call archon
provider: claude
worktree:
  enabled: false
nodes:
  - id: bash-archon
    bash: archon version > bash-version.txt && printf %s "$ARCHON_HOME" > bash-home.txt
  - id: agent-archon
    depends_on: [bash-archon]
    prompt: Run archon version.
`
    );
    const rawArchon = archonCliInvocation()
      .map(part => `'${part.replaceAll("'", "'\\''")}'`)
      .join(' ');
    // Ambient forge credentials (an App and a token together are refused at boot) are the
    // machine's, not this test's: blank them, '' so a Bun child's .env cannot restore them.
    const noForgeCredentials = Object.fromEntries(
      [...GITHUB_APP_KEYS, ...GH_DOTCOM_TOKEN_KEYS, ...GH_ENTERPRISE_TOKEN_KEYS].map(key => [
        key,
        '',
      ])
    );
    const env = {
      ...process.env,
      ...noForgeCredentials,
      PATH: wrongBin + delimiter + (process.env.PATH ?? ''),
      ARCHON_HOME: home,
      HOME: userHome,
      DATABASE_URL: '',
      WORKFLOW_ID: '',
      ARCHON_NODE_EXECUTION: '',
      ARCHON_CLI_COMMAND: '',
      ARCHON_TELEMETRY_DISABLED: '1',
      ARCHON_TEST_AGENT_SHELL: 'agent-shell-command',
      ARCHON_TEST_AGENT_COMMAND: [
        'archon version > agent-version.txt',
        'printf "%s|%s" "${ARCHON_HOME-unset}" "$ARCHON_INSTALL_HOME" > agent-home.txt',
        'archon home status > agent-shim-status.txt',
        `${rawArchon} home status > agent-raw-status.txt`,
      ].join(' && '),
      CLAUDE_BIN_PATH: claude,
    };
    const output = async (argv: string[]): Promise<{ code: number; out: string }> => {
      const child = Bun.spawn(argv, { cwd: project, env, stdout: 'pipe', stderr: 'pipe' });
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { code, out: stdout + stderr };
    };
    const run = await output([
      process.execPath,
      agentShellCli,
      'workflow',
      'run',
      'which-archon',
      '--folder',
      '--config',
      runConfig,
    ]);
    expect(run.code, run.out).toBe(0);
    const engine = await output([...archonCliInvocation(), 'version']);
    expect(engine.code, engine.out).toBe(0);
    expect(engine.out).toContain('Archon CLI');
    expect(await readFile(join(project, 'bash-version.txt'), 'utf8')).toBe(engine.out);
    expect(await readFile(join(project, 'agent-version.txt'), 'utf8')).toBe(engine.out);
    expect(await readFile(join(project, 'bash-home.txt'), 'utf8')).toBe(home);
    expect(await readFile(join(project, 'agent-home.txt'), 'utf8')).toBe(`|${home}`);
    for (const status of ['agent-shim-status.txt', 'agent-raw-status.txt']) {
      expect(await readFile(join(project, status), 'utf8')).toContain(`Archon home ${home}:`);
    }
  },
  60_000
);

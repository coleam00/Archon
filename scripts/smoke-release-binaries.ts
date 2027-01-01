/**
 * Every smoke a release build must pass, in order, against the binaries
 * scripts/build-binaries.sh wrote for one target. release.yml runs it on the release build and
 * test.yml's serve-binary job on every push to dev, so the two cannot run different checks.
 *
 *   bun scripts/smoke-release-binaries.ts <dist-dir> <bun-target> <version> <web-tarball>
 *
 *   version            `archon version` reports a binary build of <version>
 *   bundled defaults   `archon workflow list` lists the embedded bundled workflows
 *   docs               `archon docs` writes the embedded pages to the home and prints one of them
 *   missing provider   a run on a CLI with no provider fails before any worktree and names
 *                      `archon provider add`, on a fresh install and on one with a default set
 *   server refusal     the server refuses a mismatched CLI version and a direct launch
 *   forge metadata     the GitHub forge plugin answers metadata with protocol 1
 *   Slack chat plugin  packages/chat-slack/src/test/smoke.ts
 *   archon serve       scripts/smoke-serve.ts
 *   script steps       scripts/smoke-script-steps.ts: inline and named `runtime: bun` steps run
 *                      with no bun on the PATH and import a node_modules package, a tsconfig
 *                      alias and a package.json imports entry
 *   provider plugins   each mode of packages/core/src/test/provider-plugin-smoke.ts: initialize,
 *                      Claude Code missing and installed (not on Windows), Pi Bedrock, Pi
 *                      OAuth, Pi OAuth doctor, Pi extension, Pi image
 *
 * CI only: the last smoke deletes photon's wasm from node_modules, so a local checkout would
 * need `bun install` again afterwards.
 */
import {
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { releaseAsset } from '../packages/paths/src/release-asset';
import { serverReleaseAsset } from '../packages/paths/src/server-launch';
import {
  chatManifestSchema,
  forgeManifestSchema,
  pluginReleaseAsset,
  providerManifestSchema,
} from '../packages/plugin-manifest/src/index';
import { MAINTAINED_PROVIDER_IDS } from '../packages/provider-contract/src/registration';
import { companionSource } from './plugin-companion-sources';

const [distArg, target, version, webTarballArg] = Bun.argv.slice(2);
if (!distArg || !target || !version || !webTarballArg) {
  throw new Error(
    'Usage: smoke-release-binaries.ts <dist-dir> <bun-target> <version> <web-tarball>'
  );
}
const repoRoot = resolve(import.meta.dir, '..');
const dist = resolve(distArg);
const webTarball = resolve(webTarballArg);
const windows = target.startsWith('bun-windows-');

async function manifest<T>(plugin: string, schema: { parse(value: unknown): T }): Promise<T> {
  return schema.parse(
    await Bun.file(join(repoRoot, 'plugins', plugin, 'archon-plugin.json')).json()
  );
}
const asset = (name: string): string => join(dist, name);
const cli = asset(releaseAsset('archon', target));
const server = asset(serverReleaseAsset(target));
const forge = asset(
  pluginReleaseAsset((await manifest('forge-github', forgeManifestSchema)).executable, target)
);
const chat = asset(
  pluginReleaseAsset((await manifest('chat-slack', chatManifestSchema)).executable, target)
);
async function providerAsset(id: (typeof MAINTAINED_PROVIDER_IDS)[number]): Promise<string> {
  const { executable } = await manifest(`provider-${id}`, providerManifestSchema);
  return asset(pluginReleaseAsset(executable, target));
}
const providers = await Promise.all(MAINTAINED_PROVIDER_IDS.map(providerAsset));
const claude = await providerAsset('claude');
const pi = await providerAsset('pi');
const providerSmoke = join(repoRoot, 'packages/core/src/test/provider-plugin-smoke.ts');

const root = mkdtempSync(join(tmpdir(), 'archon-release-smoke-'));
let homes = 0;

function freshHome(): string {
  const home = join(root, `home-${++homes}`);
  mkdirSync(home);
  return home;
}

/**
 * This process's env with `set` applied, ARCHON_HOME a fresh home unless `set` names one, and
 * `unset` keys deleted.
 */
function childEnv(
  set: Record<string, string> = {},
  unset: readonly string[] = []
): Record<string, string | undefined> {
  // Deleted, not emptied: the binaries do not autoload .env, so a deleted key stays deleted.
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...set,
    ARCHON_HOME: set.ARCHON_HOME ?? freshHome(),
  };
  for (const key of unset) delete env[key];
  return env;
}

/** Run a command to completion and return its exit code and combined output, echoed. */
function capture(
  command: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {}
): { exitCode: number | null; output: string } {
  const result = Bun.spawnSync(command, {
    cwd: options.cwd,
    env: options.env ?? childEnv(),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const output = result.stdout.toString() + result.stderr.toString();
  console.log(output);
  return { exitCode: result.exitCode, output };
}

/** Run another smoke CLI under this Bun, streaming its output; fail when it fails. */
function smokeCli(args: string[], env: Record<string, string | undefined> = childEnv()): void {
  const result = Bun.spawnSync([process.execPath, ...args], {
    cwd: repoRoot,
    env,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if (result.exitCode !== 0) throw new Error(`${args.join(' ')} exited ${result.exitCode}`);
}

function expectText(output: string, text: string, failure: string): void {
  if (!output.includes(text)) throw new Error(`${failure}: expected "${text}"`);
}

/** A git repository with one empty commit, as `workflow list` and `project add` need. */
function gitRepo(): string {
  const repo = mkdtempSync(join(root, 'repo-'));
  for (const args of [
    ['init', '-q'],
    [
      '-c',
      'user.email=ci@example.com',
      '-c',
      'user.name=ci',
      'commit',
      '--allow-empty',
      '-q',
      '-m',
      'init',
    ],
  ]) {
    const { exitCode } = capture(['git', ...args], { cwd: repo });
    if (exitCode !== 0) throw new Error(`git ${args[0]} failed in ${repo}`);
  }
  return repo;
}

const smokes: { name: string; run: () => void | Promise<void> }[] = [
  {
    name: 'version',
    run() {
      const { exitCode, output } = capture([cli, 'version']);
      if (exitCode !== 0) throw new Error('Binary failed to execute');
      if (/Failed to read version|package\.json not found|bad installation/.test(output)) {
        throw new Error(
          'The version command cannot read the embedded version: BUNDLED_IS_BINARY was not set at build time'
        );
      }
      expectText(output, 'Build: binary', 'Binary reports the wrong build type');
      const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (!new RegExp(`v?${escaped}(\\s|$)`, 'm').test(output)) {
        throw new Error(`Binary does not report version ${version}`);
      }
    },
  },
  {
    name: 'bundled defaults',
    run() {
      const { exitCode, output } = capture([cli, 'workflow', 'list'], { cwd: gitRepo() });
      if (exitCode !== 0) throw new Error('workflow list failed to execute');
      expectText(
        output,
        'sdlc-build',
        'Bundled workflows did not load; the embedded JSON may be missing from the binary'
      );
    },
  },
  {
    name: 'docs',
    run() {
      const env = childEnv();
      const index = capture([cli, 'docs'], { env });
      if (index.exitCode !== 0) throw new Error('docs failed to execute');
      const folder = /^Files: (.*)$/m.exec(index.output)?.[1]?.trim();
      const page = /^ {2}([^\s:]+): /m.exec(index.output)?.[1];
      if (!folder || !page) throw new Error('docs names no folder or no page');
      const printed = capture([cli, 'docs', page], { env });
      if (printed.exitCode !== 0) throw new Error(`docs ${page} failed`);
      expectText(
        printed.output,
        readFileSync(join(folder, `${page}.md`), 'utf8'),
        'The printed page differs from its file'
      );
    },
  },
  {
    // A release CLI carries no maintained provider. A run fails before any worktree and names
    // the install command: generically on a fresh install, and for the configured provider on
    // an upgraded one. The expected text is spelled out, not imported from the code that writes
    // it, so the smoke checks what a user reads.
    name: 'missing provider',
    async run() {
      for (const [config, expected] of [
        ['', `archon provider add <${MAINTAINED_PROVIDER_IDS.join('|')}>`],
        ['defaultAssistant: claude', 'archon provider add claude'],
      ] as const) {
        const repo = gitRepo();
        const home = freshHome();
        await Bun.write(
          join(repo, '.archon/workflows/hello.yaml'),
          'name: hello\ndescription: Say hello.\nnodes:\n  - id: hello\n    prompt: Say hello.\n'
        );
        if (config) await Bun.write(join(home, 'config.yaml'), `${config}\n`);
        const env = childEnv({ ARCHON_HOME: home }, ['DEFAULT_AI_ASSISTANT']);
        const added = capture([cli, 'project', 'add', '--path', repo, '--name', 'smoke'], {
          cwd: repo,
          env,
        });
        if (added.exitCode !== 0) throw new Error('project add failed');
        const run = capture(
          [
            cli,
            'workflow',
            'run',
            '--workflow',
            'hello',
            '--project',
            'smoke',
            '--message',
            'hello',
          ],
          { cwd: repo, env }
        );
        if (run.exitCode === 0) throw new Error('A CLI with no providers ran a workflow');
        expectText(run.output, expected, 'The refusal does not name the install command');
        const worktrees = capture(['git', 'worktree', 'list'], { cwd: repo }).output.trim();
        if (worktrees.split('\n').length !== 1) {
          throw new Error('A worktree was created before the missing provider was reported');
        }
      }
    },
  },
  {
    name: 'server launch refusal',
    run() {
      const mismatched = capture([server, '--cli-version', '0.0.0'], {
        env: childEnv({ ARCHON_CLI_COMMAND: '["archon"]' }),
      });
      if (mismatched.exitCode === 0) throw new Error('Server accepted a mismatched CLI version');
      expectText(
        mismatched.output,
        `server version ${version} does not match CLI version 0.0.0`,
        'Server did not name the version mismatch'
      );
      const direct = capture([server], { env: childEnv({}, ['ARCHON_CLI_COMMAND']) });
      if (direct.exitCode === 0) throw new Error('Server accepted a direct launch');
      expectText(
        direct.output,
        'archon-server is started by `archon serve`',
        'Server did not refuse the direct launch'
      );
    },
  },
  {
    // Forge discovery accepts the plugin only if this handshake answers protocol 1.
    name: 'forge plugin metadata',
    run() {
      const result = Bun.spawnSync([forge, 'metadata'], {
        env: childEnv(),
        stdout: 'pipe',
        stderr: 'inherit',
      });
      if (result.exitCode !== 0) throw new Error(`Forge plugin metadata exited ${result.exitCode}`);
      const metadata: unknown = JSON.parse(result.stdout.toString());
      console.log(JSON.stringify(metadata));
      if (
        typeof metadata !== 'object' ||
        metadata === null ||
        !('protocol' in metadata) ||
        metadata.protocol !== 1 ||
        !('name' in metadata) ||
        metadata.name !== 'github'
      ) {
        throw new Error('Unexpected forge plugin metadata');
      }
    },
  },
  {
    name: 'Slack chat plugin',
    run: () => smokeCli([join(repoRoot, 'packages/chat-slack/src/test/smoke.ts'), chat]),
  },
  {
    name: 'archon serve',
    run: () =>
      smokeCli([join(repoRoot, 'scripts/smoke-serve.ts'), cli, server, webTarball, version]),
  },
  {
    // The script builds its own env without any directory holding a `bun`, so the binary has
    // to run the steps on the Bun it carries.
    name: 'bun script steps',
    run: () => smokeCli([join(repoRoot, 'scripts/smoke-script-steps.ts'), cli]),
  },
  {
    name: 'provider plugins initialize',
    run: () => smokeCli([providerSmoke, 'initialize', version, ...providers]),
  },
  {
    // With no CLAUDE_BIN_PATH and nothing at the native installer path the plugin reports the
    // resolver's install instructions, not a build-host module path.
    name: 'Claude plugin without Claude Code',
    run: () =>
      smokeCli(
        [providerSmoke, 'claude-code', 'missing', claude],
        childEnv({}, ['CLAUDE_BIN_PATH'])
      ),
  },
  {
    // No auth in CI, so the query itself may fail; it must not fail to find Claude Code.
    name: 'Claude plugin with Claude Code',
    run() {
      if (windows) {
        console.log('Skipped on Windows: the Claude Code installer is a bash script.');
        return;
      }
      // A home of its own, so the install leaves the runner's home as the missing smoke saw it.
      const home = mkdtempSync(join(root, 'claude-home-'));
      const install = Bun.spawnSync(
        ['bash', '-c', 'curl -fsSL https://claude.ai/install.sh | bash'],
        {
          env: { ...process.env, HOME: home },
          stdout: 'inherit',
          stderr: 'inherit',
        }
      );
      if (install.exitCode !== 0) throw new Error('The Claude Code installer failed');
      const claudeCode = join(home, '.local', 'bin', 'claude');
      try {
        accessSync(claudeCode, constants.X_OK);
      } catch {
        throw new Error(`Claude Code binary not found after the install at ${claudeCode}`);
      }
      smokeCli(
        [providerSmoke, 'claude-code', 'installed', claude],
        childEnv({ CLAUDE_BIN_PATH: claudeCode })
      );
    },
  },
  {
    name: 'Pi Bedrock',
    run: () => smokeCli([providerSmoke, 'pi-bedrock', pi]),
  },
  {
    name: 'Pi OAuth',
    run: () => smokeCli([providerSmoke, 'pi-oauth', pi]),
  },
  {
    name: 'Pi OAuth doctor',
    run: () => smokeCli([providerSmoke, 'pi-oauth-doctor', cli, pi]),
  },
  {
    name: 'Pi extension',
    run: () => smokeCli([providerSmoke, 'pi-extension', pi]),
  },
  {
    // The compiled plugin also finds photon's wasm at the node_modules path baked in at build
    // time, which would hide a missing companion. Remove it so only the installed companion can
    // serve the read. Last, because it changes node_modules.
    name: 'Pi image',
    run() {
      rmSync(companionSource('photon_rs_bg.wasm'));
      smokeCli([providerSmoke, 'pi-image', pi]);
    },
  },
];

let failed: string | undefined;
try {
  for (const path of [cli, server, forge, chat, ...providers]) chmodSync(path, 0o755);
  for (const smoke of smokes) {
    console.log(`::group::${smoke.name}`);
    try {
      await smoke.run();
    } catch (error) {
      failed = smoke.name;
      console.log('::endgroup::');
      console.log(
        `::error::${smoke.name}: ${error instanceof Error ? error.message : String(error)}`
      );
      break;
    }
    console.log('::endgroup::');
  }
} finally {
  await removeTempTree(root);
}
if (failed) process.exit(1);
console.log(`Every release smoke passed for ${target} ${version}.`);

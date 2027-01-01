import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { getSourceProviderEntry } from '../packages/paths/src/archon-paths';
import * as bundledBuild from '../packages/paths/src/bundled-build';
import { MAINTAINED_PROVIDER_IDS } from '../packages/provider-contract/src/registration';

const repoRoot = join(import.meta.dir, '..');
/**
 * The operator operations' declarations: plain data the CLI parses, routes and helps from at
 * startup, joined here from one file per resource under `OPERATOR_DECLARATION_FAMILIES`. With
 * `OPERATION_NAMES`, the only core modules CLI startup may load; the operations'
 * implementations load only when one is selected.
 */
const OPERATOR_DECLARATIONS = 'packages/core/src/operations/operator-declarations.ts';
const OPERATOR_DECLARATION_FAMILIES = 'packages/core/src/operations/operator-declarations/';
/** How an operation is named: the declarations derive their names through it, at load. */
const OPERATION_NAMES = 'packages/core/src/operations/operation-names.ts';
function isDeclarationModule(input: string | undefined): boolean {
  return (
    input === OPERATOR_DECLARATIONS ||
    input === OPERATION_NAMES ||
    (input?.startsWith(OPERATOR_DECLARATION_FAMILIES) ?? false)
  );
}
/** The operator table, which joins each declaration to its implementation. */
const OPERATOR_TABLE = 'packages/core/src/operations/operator-operations.ts';
const CLI_ENTRY_FILE = 'packages/cli/src/cli.ts';
const CLI_ENTRY = join(repoRoot, CLI_ENTRY_FILE);
/**
 * The compiled binary's entry, and the script runner it loads for a `bun` script step. Each may
 * load only itself and the flag that tells the two modes apart.
 */
const COMPILED_ENTRY_FILES = ['packages/cli/src/entry.ts', 'packages/cli/src/embedded-script.ts'];
const EMBEDDED_SCRIPT_FLAG_FILE = 'packages/paths/src/embedded-script-flag.ts';
const SERVER_ENTRY = join(repoRoot, 'packages/server/src/bin.ts');
const HOST_PROVIDERS = /packages[/\\]core[/\\]src[/\\]providers[/\\]register-host-providers\.ts$/;

type BuildMetafile = NonNullable<Bun.BuildOutput['metafile']>;

function staticallyReachableInputs(metafile: BuildMetafile, start: string): string[] {
  const pending = [start];
  const visited = new Set<string>();
  const inputs = new Set<string>();

  while (pending.length > 0) {
    const outputPath = pending.pop();
    if (outputPath === undefined || visited.has(outputPath)) continue;
    visited.add(outputPath);

    const output = metafile.outputs[outputPath];
    if (!output) throw new Error(`Build metafile references missing output '${outputPath}'.`);
    for (const input of Object.keys(output.inputs)) inputs.add(input);
    for (const imported of output.imports) {
      if (imported.kind !== 'dynamic-import') pending.push(imported.path);
    }
  }

  return [...inputs].sort();
}

function repositoryInput(path: string): string | undefined {
  const normalized = path.replaceAll('\\', '/');
  const packagesIndex = normalized.indexOf('packages/');
  return packagesIndex === -1 ? undefined : normalized.slice(packagesIndex);
}

function buildImportGraph(entry: string, outdir: string): BuildMetafile {
  const metafilePath = join(outdir, 'metafile.json');
  const result = spawnSync(
    process.execPath,
    [
      'build',
      entry,
      '--target=bun',
      '--format=esm',
      '--splitting',
      `--outdir=${outdir}`,
      `--metafile=${metafilePath}`,
    ],
    { cwd: repoRoot, encoding: 'utf8', timeout: 20000 }
  );
  if (result.status !== 0) {
    throw new Error(`Import graph build failed for ${entry}:\n${result.stdout}\n${result.stderr}`, {
      cause: result.error,
    });
  }
  return JSON.parse(readFileSync(metafilePath, 'utf8')) as BuildMetafile;
}

/**
 * What loading `entryFile` loads before any dynamic import. Each entry is built on its own:
 * split chunks of a shared build can carry inputs the entry never imports.
 */
function startupInputs(entryFile: string, buildDir: string): string[] {
  const metafile = buildImportGraph(
    join(repoRoot, entryFile),
    join(buildDir, entryFile.replaceAll('/', '_'))
  );
  const output = Object.entries(metafile.outputs).find(([, candidate]) =>
    candidate.entryPoint?.replaceAll('\\', '/').endsWith(entryFile)
  )?.[0];
  assert.ok(output, `${entryFile} is missing from its build graph`);
  return staticallyReachableInputs(metafile, output);
}

/** The GitHub source plugin and the files it imports, which normalize events and read actors. */
const GITHUB_SOURCE_PLUGIN_FILES = new Set(
  [
    'source-plugin',
    'source-config',
    'binding-reads',
    'normalize-event',
    'observed-events',
    'event-wake',
    'actor',
    'api',
    'webhook-signature',
  ].map(name => `packages/adapters/src/forge/github/${name}.ts`)
);

function forbiddenBundleInput(input: string): boolean {
  const internal = repositoryInput(input);
  if (internal?.startsWith('packages/server/')) return true;
  if (internal?.startsWith('packages/adapters/')) {
    // Declarations, platform policies and the GitHub source plugin's config schema that
    // `pack bindings` checks an event binding against, the item tracker, which a CLI
    // process runs before it exits, the forge reader `workflow wake` hands a source that
    // observes waits, the forge host, through which `item order` reads the URL it is given,
    // the project forge access `doctor` reads where a project's repository is now through,
    // the pull request reader `workflow wake` and `hold set` read an awaited pull request
    // through, and the source plugins Archon carries (`archon:github`, `archon:standard-webhooks`),
    // which `workflow wake` loads. None of them is server or chat code.
    return (
      internal !== 'packages/adapters/src/platform-policies.ts' &&
      !GITHUB_SOURCE_PLUGIN_FILES.has(internal) &&
      internal !== 'packages/adapters/src/forge/source-forge-reader.ts' &&
      internal !== 'packages/adapters/src/forge-host.ts' &&
      internal !== 'packages/adapters/src/project-forge-access.ts' &&
      internal !== 'packages/adapters/src/pull-request-reader.ts' &&
      !internal.startsWith('packages/adapters/src/sources/') &&
      !internal.startsWith('packages/adapters/src/item-tracker/') &&
      !internal.endsWith('/policy.ts')
    );
  }
  // Shared runtime schemas use @hono/zod-openapi. Its empty Hono wrappers are
  // permitted; removing them requires the separate SDK schema work (#3647).
  return /(?:^|[/\\])node_modules[/\\](?:better-auth|@better-auth[/\\][^/\\]+|@slack[/\\][^/\\]+)(?:[/\\]|$)/.test(
    input
  );
}

// Release binaries load Claude, Codex and Pi from installed provider plugins.
// Codex has no bundled npm SDK (its provider drives the spawned codex binary), so its
// in-process provider module is the evidence that Codex was bundled.
const MAINTAINED_PROVIDER_IMPLEMENTATIONS = MAINTAINED_PROVIDER_IDS.map(id =>
  relative(repoRoot, join(dirname(getSourceProviderEntry(id)), 'provider.ts')).replaceAll('\\', '/')
);

function maintainedProviderInput(input: string): boolean {
  const internal = repositoryInput(input);
  if (internal !== undefined && MAINTAINED_PROVIDER_IMPLEMENTATIONS.includes(internal)) return true;
  return /(?:^|[/\\])node_modules[/\\](?:@anthropic-ai[/\\]claude-agent-sdk|@openai[/\\]codex[^/\\]*|@earendil-works[/\\]pi-[^/\\]+)(?:[/\\]|$)/.test(
    input
  );
}

interface BundleRestore {
  serverImport?: boolean;
  inProcessProviders?: boolean;
}

async function forbiddenBundleInputs(
  entry: string,
  forbidden: (input: string) => boolean,
  restore: BundleRestore = {}
): Promise<string[]> {
  const result = await Bun.build({
    entrypoints: [entry],
    target: 'bun',
    minify: true,
    metafile: true,
    plugins: [
      {
        name: 'prove-bundle-boundary',
        setup(build): void {
          // Release builds rewrite this module before bundling. Inspect that mode,
          // including branches the source-checkout constants would eliminate.
          build.onLoad({ filter: /packages[/\\]paths[/\\]src[/\\]bundled-build\.ts$/ }, () => ({
            contents: Object.entries({ ...bundledBuild, BUNDLED_IS_BINARY: true })
              .map(([name, value]) => `export const ${name} = ${JSON.stringify(value)};`)
              .join('\n'),
            loader: 'ts',
          }));
          if (restore.serverImport) {
            build.onLoad(
              { filter: /packages[/\\]cli[/\\]src[/\\]commands[/\\]serve\.ts$/ },
              async args => ({
                contents: `${await Bun.file(args.path).text()}\nconst server = await import('@archon/server'); await server.startServer();`,
                loader: 'ts',
              })
            );
          }
          if (restore.inProcessProviders) {
            build.onLoad({ filter: HOST_PROVIDERS }, async args => ({
              contents: `${await Bun.file(args.path).text()}\nimport { registerInProcessProviders } from '@archon/providers/in-process';\nregisterInProcessProviders();`,
              loader: 'ts',
            }));
          }
        },
      },
    ],
  });
  if (!result.success || !result.metafile)
    throw new Error(
      `Bundle build failed for ${entry}: ${result.logs.map(message => message.message).join('\n')}`
    );
  const inputs: string[] = [];
  for (const output of Object.values(result.metafile.outputs)) {
    for (const [input, contribution] of Object.entries(output.inputs)) {
      if (contribution.bytesInOutput > 0 && forbidden(input)) {
        inputs.push(`${input}: ${contribution.bytesInOutput} bytes`);
      }
    }
  }
  return inputs.sort();
}

/** Workflow discovery, the definition loader and the Ajv compile behind `output_format`. */
const DEFINITION_MACHINERY = new Set([
  'packages/workflows/src/workflow-discovery.ts',
  'packages/workflows/src/loader.ts',
  'packages/workflows/src/structured-output.ts',
]);

/** The workflow route barrel, the commands that read no definition, and the hosts they build. */
const DEFINITION_FREE_ENTRIES = [
  'packages/cli/src/commands/workflow.ts',
  'packages/cli/src/commands/workflow-get.ts',
  'packages/cli/src/commands/workflow-query.ts',
  'packages/cli/src/commands/workflow-control.ts',
  'packages/core/src/workflows/file-host.ts',
  'packages/core/src/workflows/sql-host.ts',
];

/**
 * Invocations that select no operation: the help of the index, of a group and of a command
 * outside the operator table, an option error, a usage error on an operator command, and an
 * unrelated two-word command. Routing them reads declarations only, so none loads an
 * implementation. The help of one operator command is the one help form that does: it prints
 * what the table says of the operation.
 */
const NO_OPERATION_INVOCATIONS = [
  ['--help'],
  ['help', 'workflow'],
  ['workflow', '--help'],
  ['isolation', '--help'],
  ['workflow', 'artifacts', '--help'],
  ['workflow', 'abandon', '--days', '3'],
  ['version', '--json=oops'],
  ['trigger', 'list'],
];

/** Records every core module a process evaluates, written to PROBE_OUT on exit. */
const MODULE_LOAD_PROBE = `
import { plugin } from 'bun';
import { writeFileSync } from 'node:fs';
const loaded = [];
plugin({
  name: 'module-load-probe',
  setup(build) {
    build.onLoad({ filter: /packages[/\\\\]core[/\\\\]src[/\\\\].*\\.ts$/ }, async args => {
      loaded.push(args.path);
      return { contents: await Bun.file(args.path).text(), loader: 'ts' };
    });
  },
});
process.on('exit', () => writeFileSync(process.env.PROBE_OUT, JSON.stringify(loaded)));
`;

/**
 * Run the CLI for each invocation that selects no operation and assert, at runtime, that it
 * loads neither the operator table nor any module the table imports beside the
 * declarations. The static graph cannot see this: the table is reached by a dynamic import.
 */
async function assertNoOperationLoads(tableMetafile: BuildMetafile): Promise<void> {
  const table = Object.entries(tableMetafile.inputs).find(
    ([input]) => repositoryInput(input) === OPERATOR_TABLE
  )?.[1];
  assert.ok(table, `${OPERATOR_TABLE} is missing from its build graph`);
  const implementations = new Set([
    OPERATOR_TABLE,
    ...table.imports
      .map(imported => repositoryInput(imported.path))
      .filter(
        (input): input is string =>
          input !== undefined && input.startsWith('packages/') && !isDeclarationModule(input)
      ),
  ]);
  const scratch = mkdtempSync(join(tmpdir(), 'archon-cli-module-loads-'));
  try {
    const probe = join(scratch, 'probe.ts');
    writeFileSync(probe, MODULE_LOAD_PROBE);
    for (const [index, argv] of NO_OPERATION_INVOCATIONS.entries()) {
      // A trace path of its own, absent before the spawn: no invocation can read another's trace.
      const out = join(scratch, `loaded-${index}.json`);
      const result = spawnSync(process.execPath, ['--preload', probe, CLI_ENTRY, ...argv], {
        cwd: scratch,
        // A scratch home, and no inherited Archon or GitHub configuration.
        env: { PATH: process.env.PATH, HOME: scratch, ARCHON_HOME: scratch, PROBE_OUT: out },
        encoding: 'utf8',
        timeout: 60000,
      });
      const command = `archon ${argv.join(' ')}`;
      // The exit status is not asserted: `version --json=oops` exits 1 by design, and
      // `process.exit` still runs the probe's exit handler, so that trace is the whole run. A
      // spawn error, a timeout or other signal, or a child that wrote no trace leaves none.
      if (result.error || result.signal || !existsSync(out)) {
        throw new Error(
          `${command} was not observed (status ${result.status}, signal ${result.signal}):\n${result.stderr}`,
          { cause: result.error }
        );
      }
      const loaded = (JSON.parse(readFileSync(out, 'utf8')) as string[])
        .map(repositoryInput)
        .filter((input): input is string => input !== undefined && implementations.has(input));
      assert.deepEqual(loaded, [], `${command} loads an operator operation's implementation`);
    }
  } finally {
    await removeTempTree(scratch);
  }
}

const buildDir = mkdtempSync(join(tmpdir(), 'archon-cli-import-graph-'));
try {
  // `cli.ts` strips the project's `.env` keys as its first import, which comes first only while
  // the compiled entry loads nothing before it. An npm package has no repository path, so its
  // input is kept as it is: it fails the check too.
  for (const entryFile of COMPILED_ENTRY_FILES) {
    assert.deepEqual(
      startupInputs(entryFile, buildDir).map(input => repositoryInput(input) ?? input),
      [entryFile, EMBEDDED_SCRIPT_FLAG_FILE],
      `${entryFile} loads more than the script flag: in a compiled Archon that code runs before ` +
        "the project's .env keys are stripped, or inside a bun script step"
    );
  }
  const forbidden = startupInputs(CLI_ENTRY_FILE, buildDir)
    .map(repositoryInput)
    .filter(
      (input): input is string =>
        input !== undefined &&
        !isDeclarationModule(input) &&
        (input.startsWith('packages/cli/src/commands/') ||
          input.startsWith('packages/core/src/') ||
          input.startsWith('packages/git/src/') ||
          input.startsWith('packages/providers/src/') ||
          input.startsWith('packages/workflows/src/'))
    );
  assert.deepEqual(forbidden, [], 'CLI startup imports heavyweight implementation');
  // The declarations stay plain data: they import nothing that runs.
  const declarationsMetafile = buildImportGraph(
    join(repoRoot, OPERATOR_DECLARATIONS),
    join(buildDir, 'declarations')
  );
  assert.deepEqual(
    Object.keys(declarationsMetafile.inputs).filter(
      input => !isDeclarationModule(repositoryInput(input))
    ),
    [],
    'The operator declarations import code; CLI startup would load it'
  );
  await assertNoOperationLoads(
    buildImportGraph(join(repoRoot, OPERATOR_TABLE), join(buildDir, 'table'))
  );
  const policyMetafile = buildImportGraph(
    join(repoRoot, 'packages/adapters/src/platform-policies.ts'),
    join(buildDir, 'platform-policies')
  );
  const policyInputs = Object.keys(policyMetafile.inputs)
    .map(repositoryInput)
    .filter((input): input is string => input !== undefined);
  assert.ok(
    policyInputs.every(
      input =>
        input === 'packages/adapters/src/platform-policies.ts' ||
        (input.startsWith('packages/adapters/src/') && input.endsWith('/policy.ts')) ||
        input.startsWith('packages/core/src/platforms/') ||
        input === 'packages/core/src/workflows/headless-policy.ts' ||
        input === 'packages/core/src/schemas/user.ts'
    ),
    'Platform policy bootstrap imports an implementation outside its declaration boundary'
  );
  // A workflow command that reads no definition (get, runs, status, answer, approve, …)
  // must not pay for discovering and compiling every workflow. The hosts are here because
  // every gated workflow command builds one before it runs.
  for (const entryFile of DEFINITION_FREE_ENTRIES) {
    const loaded = startupInputs(entryFile, buildDir)
      .map(repositoryInput)
      .filter((input): input is string => input !== undefined && DEFINITION_MACHINERY.has(input));
    assert.deepEqual(
      loaded,
      [],
      `A workflow command that reads no definition loads workflow discovery, the loader or Ajv: ${entryFile}`
    );
  }
  console.log('Compiled entry, CLI startup and definition-free command import boundaries pass.');
  if (process.env.CI) {
    const cliForbidden = (input: string): boolean =>
      forbiddenBundleInput(input) || maintainedProviderInput(input);
    const forbidden = await forbiddenBundleInputs(CLI_ENTRY, cliForbidden);
    assert.deepEqual(
      forbidden,
      [],
      `CLI bundle contains server, chat or maintained provider code:\n${forbidden.join('\n')}`
    );
    const serverForbidden = await forbiddenBundleInputs(SERVER_ENTRY, maintainedProviderInput);
    assert.deepEqual(
      serverForbidden,
      [],
      `Server bundle contains maintained provider code:\n${serverForbidden.join('\n')}`
    );
    const restored = await forbiddenBundleInputs(CLI_ENTRY, cliForbidden, {
      serverImport: true,
      inProcessProviders: true,
    });
    assert.ok(
      restored.some(input => repositoryInput(input)?.startsWith('packages/server/')),
      'Restored server import escaped the bundle check'
    );
    assert.ok(
      restored.some(input => input.includes('better-auth')),
      'Negative proof did not include auth'
    );
    assert.ok(
      restored.some(input => input.includes('packages/adapters/src/forge/github/adapter.ts')),
      'Negative proof did not include the bundled forge adapter'
    );
    for (const evidence of [
      ...MAINTAINED_PROVIDER_IMPLEMENTATIONS,
      '@anthropic-ai/claude-agent-sdk',
      '@earendil-works/pi-coding-agent',
    ]) {
      assert.ok(
        restored.some(input => input.replaceAll('\\', '/').includes(evidence)),
        `Restored in-process providers escaped the bundle check: ${evidence}`
      );
    }
    console.log(
      `Expected rejection with server import and in-process providers restored:\n${restored.join('\n')}`
    );
    console.log(
      'CLI and server bundles are free of maintained providers, and the CLI of server and chat code, including the negative proof.'
    );
  } else {
    console.log('Bundle-content proofs run in CI; local startup boundaries passed.');
  }
} finally {
  await removeTempTree(buildDir);
}

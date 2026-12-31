/**
 * Release smoke for the compiled provider plugins, driven through the same host code
 * `archon provider add` and a run use.
 *
 *   initialize <version> <plugin binary>...   each plugin answers with its id and version
 *   claude-code <missing|installed> <binary>  a one-turn Claude query reports, or does not
 *                                            report, the resolver's "Claude Code not found"
 *   pi-bedrock <binary>                       a Bedrock query with dummy AWS keys reaches a
 *                                            local stub endpoint and fails with its credential
 *                                            error, not a module-load error
 *   pi-oauth <binary>                         a credential check on a stored xAI OAuth grant,
 *                                            with no turn run first, reports it usable
 *   pi-oauth-doctor <archon> <pi binary>      the compiled `archon doctor`, with the Pi plugin
 *                                            installed in a temp ARCHON_HOME, reports a stored
 *                                            xAI and a stored ChatGPT OAuth grant usable, and
 *                                            neither usable with no grant stored
 *   pi-extension <binary>                     a turn, its continuation and a turn beside a refused
 *                                            registration run on a stub model that a Pi
 *                                            extension registers, with the extension's key
 *   pi-image <binary>                         the plugin installed with its companion files
 *                                            sends a PNG its read tool opened to a stub model,
 *                                            and reports it omitted once the companion is gone
 *
 * Modes that install the Pi plugin take each companion file from beside <binary>, under
 * its release asset name, as build-binaries.sh writes it.
 */
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  maintainedProviderPluginId,
  pluginCompanionAsset,
  pluginInstalledFiles,
  providerManifestSchema,
  providerReceiptSchema,
} from '@archon/plugin-manifest';
import { receiptPath } from '@archon/plugin-manifest/store';
import type { MessageChunk } from '@archon/provider-contract';
import { removeTempTree } from '@archon/paths/test-utils';
import { inspectProviderPlugin } from '../providers/inspect-provider-plugin';
import { processProviderRegistration } from '../providers/process-registration';
import {
  checkPiExtensionProvider,
  completionStream,
  PiExtensionFixture,
} from './pi-extension-provider';

const CLAUDE_CODE_NOT_FOUND = 'Claude Code not found';
const DUMMY_AWS_KEY_ID = 'AKIAARCHONSMOKEPROBE';
const STUB_ERROR_TYPE = 'UnrecognizedClientException';

/** A stored Pi OAuth grant that is valid for an hour, so nothing tries to refresh it. */
function dummyOAuthGrant(): Record<string, string | number> {
  return {
    type: 'oauth',
    access: 'archon-smoke-dummy-access',
    refresh: 'archon-smoke-dummy-refresh',
    expires: Date.now() + 3_600_000,
  };
}

async function smokeInitialize(version: string, binaries: string[]): Promise<void> {
  if (binaries.length === 0) throw new Error('No provider plugin binaries to smoke');
  for (const binary of binaries) {
    const descriptor = await inspectProviderPlugin(resolve(binary));
    if (!basename(binary).startsWith(`archon-provider-${descriptor.id}-`)) {
      throw new Error(`${binary} answered initialize as provider '${descriptor.id}'`);
    }
    if (descriptor.version !== version) {
      throw new Error(`${binary} reports version ${descriptor.version}, expected ${version}`);
    }
    console.log(`${basename(binary)}: ${descriptor.id} ${descriptor.version}`);
  }
}

/** The text a one-turn query surfaced, whether the provider threw or reported a failed result. */
async function claudeQueryOutput(binary: string): Promise<string> {
  const path = resolve(binary);
  const descriptor = await inspectProviderPlugin(path);
  if (descriptor.id !== 'claude') throw new Error(`${binary} is provider '${descriptor.id}'`);
  const provider = processProviderRegistration(descriptor, [path]).factory();
  const cwd = await mkdtemp(join(tmpdir(), 'archon-claude-smoke-'));
  const output: string[] = [];
  try {
    for await (const chunk of provider.sendQuery('Reply with OK.', cwd)) {
      output.push(JSON.stringify(chunk));
    }
  } catch (error) {
    output.push(error instanceof Error ? error.message : String(error));
  } finally {
    await removeTempTree(cwd);
  }
  return output.join('\n');
}

async function smokeClaudeCode(expectation: string, binary: string): Promise<void> {
  if (expectation !== 'missing' && expectation !== 'installed') {
    throw new Error(`Expected 'missing' or 'installed', got '${expectation}'`);
  }
  const output = await claudeQueryOutput(binary);
  console.log(output);
  const notFound = output.includes(CLAUDE_CODE_NOT_FOUND);
  if (expectation === 'missing' && !notFound) {
    throw new Error(`Claude plugin without Claude Code did not report '${CLAUDE_CODE_NOT_FOUND}'`);
  }
  if (expectation === 'installed' && notFound) {
    throw new Error('Claude plugin did not find the installed Claude Code');
  }
}

/**
 * pi-ai loads its Bedrock client lazily. Without the shim `sdk-setup.ts` registers, that
 * load is a computed-specifier import a compiled binary cannot embed, so a signed request
 * arriving at the stub proves the module loaded inside the compiled plugin.
 */
async function smokePiBedrock(binary: string): Promise<void> {
  const path = resolve(binary);
  const descriptor = await inspectProviderPlugin(path);
  if (descriptor.id !== 'pi') throw new Error(`${binary} is provider '${descriptor.id}'`);
  const requests: { method: string; pathname: string; authorization: string }[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      requests.push({
        method: request.method,
        pathname: new URL(request.url).pathname,
        authorization: request.headers.get('authorization') ?? '',
      });
      return Response.json(
        { message: 'The security token included in the request is invalid.' },
        { status: 403, headers: { 'x-amzn-errortype': `${STUB_ERROR_TYPE}:smoke-stub` } }
      );
    },
  });
  const agentDir = await mkdtemp(join(tmpdir(), 'archon-pi-bedrock-smoke-'));
  const chunks: MessageChunk[] = [];
  const output: string[] = [];
  try {
    await writeFile(
      join(agentDir, 'models.json'),
      JSON.stringify({
        providers: { 'amazon-bedrock': { baseUrl: `http://127.0.0.1:${server.port}` } },
      })
    );
    const provider = processProviderRegistration(descriptor, [path]).factory();
    for await (const chunk of provider.sendQuery('Reply with OK.', agentDir, undefined, {
      model: 'amazon-bedrock/amazon.nova-lite-v1:0',
      env: {
        PI_CODING_AGENT_DIR: agentDir,
        AWS_ACCESS_KEY_ID: DUMMY_AWS_KEY_ID,
        AWS_SECRET_ACCESS_KEY: 'archon-smoke-dummy-secret',
        AWS_REGION: 'us-east-1',
        // The stub speaks cleartext HTTP/1.1; the Bedrock client's default handler is HTTP/2.
        AWS_BEDROCK_FORCE_HTTP1: '1',
      },
    })) {
      chunks.push(chunk);
      output.push(JSON.stringify(chunk));
    }
  } catch (error) {
    output.push(error instanceof Error ? error.message : String(error));
  } finally {
    await server.stop(true);
    await removeTempTree(agentDir);
  }
  console.log(output.join('\n'));
  console.log('Stub requests:', JSON.stringify(requests));
  const signed = requests.some(
    request =>
      request.pathname.endsWith('/converse-stream') &&
      request.authorization.includes(`Credential=${DUMMY_AWS_KEY_ID}/`)
  );
  if (!signed) {
    throw new Error(
      'Pi Bedrock request never reached the endpoint: the Bedrock module did not load in the compiled plugin'
    );
  }
  const credentialError = chunks.some(
    chunk =>
      chunk.type === 'result' &&
      chunk.isError === true &&
      chunk.errors?.some(error => error.includes(STUB_ERROR_TYPE))
  );
  if (!credentialError) {
    throw new Error("Pi Bedrock query did not fail with the stub's credential error");
  }
}

/**
 * pi-ai loads each subscription OAuth flow through a computed-specifier import a compiled
 * binary cannot embed, so a stored OAuth grant only resolves once `sdk-setup.ts` has
 * registered the bundled flows. A credential check is the doctor and preflight path, which
 * never runs a turn first, so it has to register them itself.
 */
async function smokePiOAuth(binary: string): Promise<void> {
  const path = resolve(binary);
  const descriptor = await inspectProviderPlugin(path);
  if (descriptor.id !== 'pi') throw new Error(`${binary} is provider '${descriptor.id}'`);
  const agentDir = await mkdtemp(join(tmpdir(), 'archon-pi-oauth-smoke-'));
  try {
    await writeFile(join(agentDir, 'auth.json'), JSON.stringify({ xai: dummyOAuthGrant() }));
    const provider = processProviderRegistration(descriptor, [path]).factory();
    const status = await provider.checkCredential({
      model: 'xai/grok-4.3',
      // An inherited XAI_API_KEY would satisfy the check without the stored grant.
      env: { PI_CODING_AGENT_DIR: agentDir, XAI_API_KEY: '' },
      signal: AbortSignal.timeout(60_000),
    });
    console.log('Credential status:', JSON.stringify(status));
    if (status.state !== 'usable') {
      throw new Error(`Pi OAuth grant was not usable: ${JSON.stringify(status)}`);
    }
  } finally {
    await removeTempTree(agentDir);
  }
}

const PI_OAUTH_DOCTOR_MODELS = [
  { model: 'xai/grok-4.7', grant: 'xai' },
  { model: 'openai-codex/gpt-5.6-sol', grant: 'openai-codex' },
] as const;

/** Doctor's database line when it opened the temp home's SQLite, not an inherited PostgreSQL. */
const DOCTOR_TEMP_SQLITE_LINE = '✓ Database: reachable (sqlite)';

/**
 * The two Pi checks doctor prints for `model`, each as its line prefix and its usable line.
 * Doctor labels a diagnostics row with the model it checked.
 */
function piDoctorChecks(model: string): { prefix: string; usable: string }[] {
  return [
    {
      prefix: `pi (${model}): Pi backend credentials: Backend credential status:`,
      usable: `✓ pi (${model}): Pi backend credentials: Backend credential status: usable`,
    },
    { prefix: 'Assistant login: pi:', usable: '✓ Assistant login: pi: usable' },
  ];
}

/**
 * Write the plugin, its companion files and its receipt the way `archon provider add` lays
 * them out, so the compiled CLI loads it as an installed maintained provider. Returns the
 * installed files, executable first.
 */
async function installPiPlugin(pluginsDir: string, binary: string): Promise<string[]> {
  const path = resolve(binary);
  const descriptor = await inspectProviderPlugin(path);
  if (descriptor.id !== 'pi') throw new Error(`${binary} is provider '${descriptor.id}'`);
  const manifest = providerManifestSchema.parse(
    JSON.parse(
      await readFile(
        resolve(import.meta.dir, '../../../../plugins/provider-pi/archon-plugin.json'),
        'utf8'
      )
    )
  );
  const [executable, ...companions] = pluginInstalledFiles(manifest, process.platform);
  const sources = [
    path,
    ...companions.map(file => join(dirname(path), pluginCompanionAsset(manifest.executable, file))),
  ];
  await mkdir(pluginsDir, { recursive: true });
  const files: { path: string; sha256: string }[] = [];
  for (const [index, file] of [executable, ...companions].entries()) {
    await copyFile(sources[index], join(pluginsDir, file));
    const bytes = await readFile(join(pluginsDir, file));
    files.push({ path: file, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  await chmod(join(pluginsDir, executable), 0o755);
  const id = maintainedProviderPluginId('pi');
  const receipt = providerReceiptSchema.parse({
    schemaVersion: 1,
    id,
    manifest,
    tag: `v${descriptor.version}`,
    // Receipt metadata only; the loader never reads it, so the smoke does not need git.
    commit: '0'.repeat(40),
    installedAt: new Date().toISOString(),
    files,
    descriptor,
  });
  const file = receiptPath(pluginsDir, id);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(receipt, null, 2)}\n`);
  return files.map(installed => join(pluginsDir, installed.path));
}

interface DoctorCase {
  archon: string;
  cwd: string;
  agentDir: string;
  env: Record<string, string | undefined>;
  model: string;
  grant: string;
  stored: boolean;
}

/**
 * One `archon doctor` run with `grant` stored or not. A stored grant must make both
 * doctor lines usable. With an empty auth.json both lines must still be printed and
 * neither may be usable, so neither a pass from elsewhere nor a doctor run that never
 * reached the Pi checks gets through.
 * The exit status is reported so a timeout is not misread as a missing line.
 */
async function checkDoctorCase(run: DoctorCase): Promise<void> {
  const grants = run.stored ? { [run.grant]: dummyOAuthGrant() } : {};
  await writeFile(join(run.agentDir, 'auth.json'), JSON.stringify(grants));
  const child = Bun.spawn([resolve(run.archon), 'doctor'], {
    cwd: run.cwd,
    env: run.env,
    stdout: 'pipe',
    stderr: 'pipe',
    signal: AbortSignal.timeout(120_000),
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const status = child.signalCode ? `signal ${child.signalCode}` : `exit ${child.exitCode}`;
  const stored = run.stored ? `on a stored ${run.grant} OAuth grant` : 'with no stored grant';
  const label = `${run.model} ${stored} (${status})`;
  console.log(`--- archon doctor, ${label} ---`);
  console.log(stdout);
  if (stderr.trim()) console.log(stderr);
  if (!stdout.includes(DOCTOR_TEMP_SQLITE_LINE)) {
    throw new Error(`archon doctor for ${label} did not report '${DOCTOR_TEMP_SQLITE_LINE}'`);
  }
  for (const check of piDoctorChecks(run.model)) {
    if (!run.stored && !stdout.includes(check.prefix)) {
      throw new Error(`archon doctor for ${label} did not report '${check.prefix}'`);
    }
    if (stdout.includes(check.usable) !== run.stored) {
      throw new Error(
        `archon doctor for ${label} ${run.stored ? 'did not report' : 'reported'} '${check.usable}'`
      );
    }
  }
}

/**
 * The doctor path on top of `pi-oauth`: doctor loads the installed plugin, maps its
 * diagnostics, and runs the assistant login check, so a break in any of those shows here.
 */
async function smokePiOAuthDoctor(archon: string, binary: string): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'archon-pi-oauth-doctor-'));
  try {
    const archonHome = join(root, 'home');
    const agentDir = join(root, 'pi');
    const cwd = join(root, 'cwd');
    await mkdir(agentDir, { recursive: true });
    await mkdir(cwd, { recursive: true });
    await installPiPlugin(join(archonHome, 'plugins'), binary);
    // An inherited key would satisfy the check without the stored grant under test. An
    // inherited DATABASE_URL, or a Docker marker that replaces ARCHON_HOME with /.archon,
    // would send doctor's writes outside the temp home.
    const env = {
      ...process.env,
      XAI_API_KEY: '',
      OPENAI_API_KEY: '',
      DATABASE_URL: '',
      ARCHON_DOCKER: '',
      WORKSPACE_PATH: '',
      ARCHON_HOME: archonHome,
      PI_CODING_AGENT_DIR: agentDir,
      DO_NOT_TRACK: '1',
    };
    for (const { model, grant } of PI_OAUTH_DOCTOR_MODELS) {
      // The bundled workflows ask for tiers, and Pi has no built-in tier defaults. Binding
      // them to the model lets doctor resolve what is selected, so it diagnoses Pi with that
      // model; unresolved, doctor diagnoses every provider without one.
      const tiers = ['small', 'medium', 'large']
        .map(tier => `  ${tier}:\n    provider: pi\n    model: ${model}\n`)
        .join('');
      await writeFile(
        join(archonHome, 'config.yaml'),
        `defaultAssistant: pi\nassistants:\n  pi:\n    model: ${model}\ntiers:\n${tiers}`
      );
      for (const stored of [true, false]) {
        await checkDoctorCase({ archon, cwd, agentDir, env, model, grant, stored });
      }
    }
  } finally {
    await removeTempTree(root);
  }
}

async function smokePiExtension(binary: string): Promise<void> {
  const path = resolve(binary);
  const descriptor = await inspectProviderPlugin(path);
  if (descriptor.id !== 'pi') throw new Error(`${binary} is provider '${descriptor.id}'`);
  const fixture = await PiExtensionFixture.create();
  try {
    await checkPiExtensionProvider(
      fixture,
      processProviderRegistration(descriptor, [path]).factory()
    );
    console.log('Pi ran three turns on the model an extension registered');
  } finally {
    await fixture.close();
  }
}

/** A 2x2 red PNG, small enough that Pi only has to decode and re-encode it. */
const SMOKE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==',
  'base64'
);
const IMAGE_OMITTED = '[Image omitted';

/**
 * What one turn sent the model after Pi's read tool opened a PNG: the stub model calls
 * `read` on its first request and records the follow-up request that carries the result.
 */
async function piReadImageRequest(executable: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'archon-pi-image-smoke-'));
  const png = join(root, 'proof.png');
  let followUp: string | undefined;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = await request.text();
      if (!body.includes('"tool_calls"')) {
        return completionStream(
          {
            tool_calls: [
              {
                index: 0,
                id: 'call_read',
                type: 'function',
                function: { name: 'read', arguments: JSON.stringify({ path: png }) },
              },
            ],
          },
          'tool_calls'
        );
      }
      followUp = body;
      return completionStream({ content: 'OK' }, 'stop');
    },
  });
  const output: string[] = [];
  try {
    await writeFile(png, SMOKE_PNG);
    await writeFile(
      join(root, 'models.json'),
      JSON.stringify({
        providers: {
          smoke: {
            baseUrl: `http://127.0.0.1:${server.port}/v1`,
            api: 'openai-completions',
            apiKey: 'archon-smoke-dummy-key',
            models: [{ id: 'vision', input: ['text', 'image'] }],
          },
        },
      })
    );
    const descriptor = await inspectProviderPlugin(executable);
    const provider = processProviderRegistration(descriptor, [executable]).factory();
    for await (const chunk of provider.sendQuery(`Read ${png}.`, root, undefined, {
      model: 'smoke/vision',
      env: { PI_CODING_AGENT_DIR: root },
    })) {
      output.push(JSON.stringify(chunk));
    }
  } catch (error) {
    output.push(error instanceof Error ? error.message : String(error));
  } finally {
    await server.stop(true);
    await removeTempTree(root);
  }
  if (followUp === undefined) {
    throw new Error(`The stub model never received the read result:\n${output.join('\n')}`);
  }
  return followUp;
}

/**
 * pi resizes every image its read tool opens with photon-node, whose code reads its wasm
 * from its own folder. A compiled plugin has none, so Pi falls back to the file beside the
 * executable, which `archon provider add` installs as a companion. The run without the
 * companion must omit the image: otherwise the wasm was found elsewhere, such as at the
 * build machine's node_modules path the binary has baked in, and the first run proved nothing.
 */
async function smokePiImage(binary: string): Promise<void> {
  const pluginsDir = await mkdtemp(join(tmpdir(), 'archon-pi-image-plugins-'));
  try {
    const [executable, ...companions] = await installPiPlugin(pluginsDir, binary);
    const installed = await piReadImageRequest(executable);
    if (installed.includes(IMAGE_OMITTED) || !installed.includes('data:image/png;base64,')) {
      throw new Error(`The installed Pi plugin did not send the image:\n${installed}`);
    }
    for (const companion of companions) await rm(companion);
    if (!(await piReadImageRequest(executable)).includes(IMAGE_OMITTED)) {
      throw new Error(
        'The Pi plugin sent the image without its photon wasm companion, so this smoke would pass vacuously: remove the build path photon_rs_bg.wasm (bun scripts/plugin-companion-sources.ts photon_rs_bg.wasm prints it) and rerun'
      );
    }
    console.log('Pi read tool sent the PNG with its companion and omitted it without');
  } finally {
    await removeTempTree(pluginsDir);
  }
}

if (import.meta.main) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'initialize' && args[0]) await smokeInitialize(args[0], args.slice(1));
  else if (mode === 'claude-code' && args.length === 2) await smokeClaudeCode(args[0], args[1]);
  else if (mode === 'pi-bedrock' && args.length === 1) await smokePiBedrock(args[0]);
  else if (mode === 'pi-oauth' && args.length === 1) await smokePiOAuth(args[0]);
  else if (mode === 'pi-oauth-doctor' && args.length === 2)
    await smokePiOAuthDoctor(args[0], args[1]);
  else if (mode === 'pi-extension' && args.length === 1) await smokePiExtension(args[0]);
  else if (mode === 'pi-image' && args.length === 1) await smokePiImage(args[0]);
  else {
    throw new Error(
      'Usage: provider-plugin-smoke.ts initialize <version> <binary>... | claude-code <missing|installed> <binary> | pi-bedrock <binary> | pi-oauth <binary> | pi-oauth-doctor <archon> <pi binary> | pi-extension <binary> | pi-image <binary>'
    );
  }
}

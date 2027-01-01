import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { getArchonConfigPath } from '@archon/paths';
import { publishArchonCliCommand } from '@archon/paths/cli-command';
import { ProcessAgentProvider } from '@archon/core/providers/process-provider';
import { serveProvider } from '@archon/provider-contract/plugin';
import { createFileWorkflowStore } from '@archon/workflows/file-store';
import { runAttention } from '@archon/workflows/schemas/run-attention';
import { probeRunOwner, startRunLiveOwner } from '@archon/core/services/run-live-owner';
import type { ResourceStartRequestInspection } from '@archon/workflows/resource-start-store';
import { claimDetachedRunProcessOwner } from '../detached-run-control';
import { spawnAdmitted } from '../spawn-admitted';
import { descriptor } from '../../../../core/src/providers/fixtures/process-provider-data';

/*
 * A real detached run owner for the Windows stop tests. Every process it starts carries
 * `<dir>` on its command line, so the spec can find survivors by it.
 *
 * - `orphan`: start an intermediate that starts a detached grandchild and exits, so the
 *   grandchild's parent is gone before any stop begins.
 * - `orphan-exit`: start the same orphan, then, once `<dir>/exit` exists, exit by itself, as
 *   an owner does when its run ends, with no stop.
 * - `trigger-exit`: as `orphan-exit`, but on `<dir>/exit` first start a trigger executor
 *   through `spawnAdmitted`, as a run's end does for a follow-up, and exit the moment it has
 *   started. The executor reads the file store under `<dir>/home`, finds no admitted
 *   request and logs that.
 * - `spawner`: start a detached child every few milliseconds, so a stop races a spawn.
 * - `nested`: start a process, as a node would, that registers `<dir>` as a folder project
 *   and starts a real CLI workflow in it with `--no-follow`, whose executor starts through
 *   the job broker. Its run id is saved in `<dir>/child-run-id`.
 * - `nested-answer`: pause that run at an approval, answer it by its ref, then continue it
 *   with `resume --run`, which hands it to a detached owner of its own.
 * - `agent`: own no run, as a server does not. Run one turn of a provider (`agent-plugin`) whose
 *   agent starts the `nested` workflow, and be ready once the turn ended.
 */

const [runId, dir, mode] = process.argv.slice(2);
const modes = [
  'orphan',
  'orphan-exit',
  'trigger-exit',
  'spawner',
  'nested',
  'nested-answer',
  'agent',
  'agent-plugin',
  'relay',
  'relay-answer',
];
if (!runId || !dir || !mode || !modes.includes(mode)) {
  throw new Error(`Usage: windows-run-owner.ts <run-id> <dir> <${modes.join('|')}>`);
}

const idle = 'setInterval(() => undefined, 1000);';

function writeReady(): void {
  // Written aside and renamed into place: the spec reads the file as soon as it exists.
  const readyPath = join(dir, 'ready');
  writeFileSync(`${readyPath}.tmp`, String(process.pid));
  renameSync(`${readyPath}.tmp`, readyPath);
}

/** The `nested-child` workflow in `<dir>`, whose node writes `<dir>/child-ready` and holds. */
function writeNestedWorkflow(approval: boolean): void {
  const workflows = join(dir, '.archon', 'workflows');
  mkdirSync(workflows, { recursive: true });
  mkdirSync(join(dir, 'home'));
  writeFileSync(getArchonConfigPath(join(dir, 'home')), 'store: files\n');
  const readyPath = join(dir, 'child-ready');
  const script = `import { writeFileSync, renameSync } from 'node:fs'; writeFileSync(${JSON.stringify(`${readyPath}.tmp`)}, String(process.pid)); renameSync(${JSON.stringify(`${readyPath}.tmp`)}, ${JSON.stringify(readyPath)}); setInterval(() => {}, 1000);`;
  // The survivor query needs the directory on argv; inline source travels over stdin.
  const scripts = join(dir, '.archon', 'scripts');
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, 'hold.ts'), script);
  writeFileSync(
    join(workflows, 'nested-child.yaml'),
    `name: nested-child
description: Nested detached owner fixture
worktree:
  enabled: false
nodes:
${approval ? '  - id: review\n    wait:\n      attention: Continue?\n      form: approval\n' : ''}  - id: hold
${approval ? '    depends_on: [review]\n' : ''}    runtime: bun
    script: hold
`
  );
}

/** Run the real CLI with `args` and `--json` from `<dir>`; returns its stdout. */
async function cli(args: string[]): Promise<string> {
  const child = Bun.spawn(
    [
      process.execPath,
      resolve(import.meta.dir, '..', '..', 'cli.ts'),
      ...args,
      '--json',
      '--cwd',
      dir,
    ],
    {
      cwd: dir,
      env: {
        ...process.env,
        ARCHON_HOME: join(dir, 'home'),
        ARCHON_TELEMETRY_DISABLED: '1',
        DATABASE_URL: '',
      },
      stdout: 'pipe',
      stderr: 'inherit',
    }
  );
  const stdout = await new Response(child.stdout).text();
  const code = await child.exited;
  if (code !== 0) throw new Error(`Nested CLI launch failed (${String(code)}): ${stdout}`);
  return stdout;
}

/** Run `archon workflow <args>` and return the run id it names. */
async function runCli(args: string[]): Promise<string> {
  const parsed: unknown = JSON.parse(await cli(['workflow', ...args]));
  // A resume names the runs it continues (`{ ok, runs: [{ runId }] }`); the others name one.
  const ack =
    typeof parsed === 'object' && parsed !== null && 'runs' in parsed && Array.isArray(parsed.runs)
      ? (parsed.runs[0] as unknown)
      : parsed;
  if (
    typeof ack !== 'object' ||
    ack === null ||
    !('runId' in ack) ||
    typeof ack.runId !== 'string'
  ) {
    throw new Error('Nested CLI launch returned no run id');
  }
  return ack.runId;
}

if (mode === 'agent') {
  publishArchonCliCommand();
  writeNestedWorkflow(false);
  const plugin: [string, ...string[]] = [process.execPath, import.meta.path, runId, dir];
  const provider = new ProcessAgentProvider(descriptor, [...plugin, 'agent-plugin'], 'source');
  for await (const _chunk of provider.sendQuery('start a run', dir)) continue;
  writeReady();
  setInterval(() => undefined, 1_000);
} else if (mode === 'agent-plugin') {
  await serveProvider({
    descriptor,
    create: () => ({
      getType: () => descriptor.id,
      getCapabilities: () => descriptor.capabilities,
      checkCredential: async () => ({ state: 'usable', source: 'native' }),
      listModels: async () => ({ state: 'unsupported' }),
      async *sendQuery() {
        const shell = Bun.spawn([process.execPath, import.meta.path, runId, dir, 'relay'], {
          stdio: ['ignore', 'ignore', 'inherit'],
        });
        if ((await shell.exited) !== 0) throw new Error('The agent could not start the run');
        yield { type: 'settled' as const };
      },
    }),
  });
} else if (mode === 'relay' || mode === 'relay-answer') {
  await cli(['project', 'add', '--path', dir, '--folder', '--name', 'nested']);
  const childRunId = await runCli([
    ...['run', '--workflow', 'nested-child', '--project', 'nested', '--no-follow'],
  ]);
  if (mode === 'relay-answer') {
    const store = await createFileWorkflowStore({ root: join(dir, 'home', 'store') });
    while (
      (await store.getWorkflowRun(childRunId))?.status !== 'paused' ||
      (await probeRunOwner(childRunId)) === 'answers'
    ) {
      await Bun.sleep(25);
    }
    const paused = await store.getWorkflowRun(childRunId);
    const question = paused && runAttention(paused);
    if (question?.kind !== 'attention') throw new Error('The child is not at its attention wait');
    const answeredRunId = await runCli(['answer', '--ref', question.ref, '--choose', 'approve']);
    if (answeredRunId !== childRunId) throw new Error('The answer named a different run');
    const continuedRunId = await runCli(['resume', '--run', childRunId]);
    if (continuedRunId !== childRunId) throw new Error('The resume continued a different run');
  }
  writeFileSync(join(dir, 'child-run-id'), childRunId);
  process.exit(0);
} else {
  if (mode === 'trigger-exit') {
    // The executor this owner starts reads this home; it must not reach the operator's.
    const home = join(dir, 'home');
    mkdirSync(home);
    writeFileSync(getArchonConfigPath(home), 'store: files\n');
    Object.assign(process.env, {
      ARCHON_HOME: home,
      ARCHON_TELEMETRY_DISABLED: '1',
      DATABASE_URL: '',
    });
  }
  await claimDetachedRunProcessOwner();
  await startRunLiveOwner(runId, { detachedProcessPid: process.pid });

  if (mode === 'orphan' || mode === 'orphan-exit' || mode === 'trigger-exit') {
    const intermediate = spawn(
      process.execPath,
      [
        '-e',
        [
          "const { spawn } = require('node:child_process');",
          "const fs = require('node:fs');",
          "const path = require('node:path');",
          'const dir = process.argv[1];',
          `const child = spawn(process.execPath, ['-e', ${JSON.stringify(idle)}, dir], { detached: true, stdio: 'ignore', windowsHide: true });`,
          "fs.writeFileSync(path.join(dir, 'grandchild'), String(child.pid));",
          'process.exit(0);',
        ].join('\n'),
        dir,
      ],
      { stdio: 'ignore', windowsHide: true }
    );
    intermediate.on('error', error => {
      throw error;
    });
    intermediate.once('exit', () => {
      writeReady();
      if (mode === 'orphan') return;
      const timer = setInterval(() => {
        if (!existsSync(join(dir, 'exit'))) return;
        clearInterval(timer);
        if (mode === 'orphan-exit') process.exit(0);
        // `spawnAdmitted` reads only the request's status, its checkout, and the user the
        // run started for, which this run has none of.
        const admitted = {
          status: 'admitted',
          launch: { execution: { cwd: dir }, run: {} },
        } as unknown as ResourceStartRequestInspection;
        // The request id carries `<dir>`'s name so the spec's cleanup can find the executor.
        void spawnAdmitted(
          { deps: { store: { getResourceStartRequest: async () => admitted } } },
          basename(dir),
          'fixture-host'
        ).then(() => process.exit(0));
      }, 25);
    });
  } else if (mode === 'spawner') {
    const kidsDir = join(dir, 'kids');
    const loop = (): void => {
      const child = spawn(process.execPath, ['-e', idle, dir], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      writeFileSync(join(kidsDir, String(child.pid)), '');
      setTimeout(loop, 10);
    };
    mkdirSync(kidsDir);
    loop();
    writeReady();
  } else if (mode === 'nested' || mode === 'nested-answer') {
    writeNestedWorkflow(mode === 'nested-answer');
    const relay = spawn(
      process.execPath,
      [import.meta.path, runId, dir, mode === 'nested-answer' ? 'relay-answer' : 'relay'],
      {
        stdio: 'ignore',
        windowsHide: true,
      }
    );
    relay.on('error', error => {
      throw error;
    });
    relay.once('exit', code => {
      if (code !== 0) throw new Error(`The nested launch exited ${String(code)}`);
      writeReady();
    });
  }

  setInterval(() => undefined, 1_000);
}

import { describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archonCliInvocation } from '@archon/paths/cli-command';
import {
  RUN_JOB_ESCAPE_BUN_CONFIG_ARG,
  RUN_JOB_ESCAPE_ENV,
  waitForRunJobEscapeBroker,
} from '@archon/paths/run-job-broker';
import { trackTempRoots } from '@archon/paths/test-utils';
import { createFileWorkflowStore } from '@archon/workflows/file-store';
import { probeRunOwner } from '@archon/core/services/run-live-owner';
import { requestDetachedRunStop } from '@archon/core/services/run-owner-stop';
import {
  acceptRelayConnection,
  isDetachedLaunch,
  parseTriggerExecutorArgs,
  relayOutsideRunJob,
  serveRunJobEscape,
  type TriggerExecutorCommand,
  triggerExecutorArgs,
} from './run-job-escape';

const trackTempRoot = trackTempRoots();

function stubProgram(): [string, string] {
  const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-escape-cli-')));
  const path = join(dir, 'cli.ts');
  writeFileSync(
    path,
    `console.log(JSON.stringify({ marker: process.env.${RUN_JOB_ESCAPE_ENV} ?? null, cwd: process.cwd(), value: process.env.ARCHON_RELAY_TEST })); console.error('relayed'); process.exit(3);`
  );
  return [process.execPath, path];
}

async function bootBrokerStub(body: string) {
  const broker = spawn(
    process.execPath,
    ['-e', `console.log('booted'); process.stdin.once('data', () => { ${body} });`],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  );
  await new Promise<void>((resolve, reject) => {
    broker.stdout.once('data', () => resolve());
    broker.once('error', reject);
  });
  return broker;
}

function brokerPipe(): string {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\archon-escape-test-${crypto.randomUUID()}`
    : join(trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-escape-'))), 'broker.sock');
}

const CLI_PATH = join(import.meta.dir, '..', 'cli.ts');

/** The env a spawned CLI runs with: a scratch home, and no run identity a node would carry. */
function cliEnv(home: string): Record<string, string | undefined> {
  return {
    ...process.env,
    ARCHON_HOME: home,
    ARCHON_TELEMETRY_DISABLED: '1',
    DATABASE_URL: '',
    BUN_OPTIONS: '',
    WORKFLOW_ID: '',
    ARCHON_NODE_EXECUTION: '',
    ARCHON_TRIGGER_HOST: '',
  };
}

/** Register `path` as the folder project `name`: a start names a registered project. */
function addFolderProject(env: Record<string, string | undefined>, path: string, name: string) {
  const added = Bun.spawnSync(
    [process.execPath, CLI_PATH, 'project', 'add', '--path', path, '--folder', '--name', name],
    { cwd: path, env, stdout: 'pipe', stderr: 'pipe' }
  );
  expect(added.exitCode, added.stdout.toString() + added.stderr.toString()).toBe(0);
}

describe('run job escape', () => {
  // The broker's Windows-only part is where it runs, which the Windows integration spec
  // covers. The relay itself is plain IPC, so it runs on every platform.
  it('relays the output and exit status of a command that runs without the escape marker', async () => {
    const pipe = brokerPipe();
    const program = stubProgram();
    const server = await serveRunJobEscape(pipe, program);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    try {
      const exit = await relayOutsideRunJob(
        pipe,
        {
          argv: [...program, 'workflow', 'resume', '--run', 'run-id'],
          cwd: process.cwd(),
          env: { ...process.env, [RUN_JOB_ESCAPE_ENV]: pipe, ARCHON_RELAY_TEST: 'preserved' },
        },
        {
          stdout: async data => {
            stdout.push(Buffer.from(data));
          },
          stderr: async data => {
            stderr.push(Buffer.from(data));
          },
        }
      );
      expect(exit).toBe(3);
      // A relayed resume that still carried the marker would relay itself forever.
      expect(JSON.parse(Buffer.concat(stdout).toString())).toEqual({
        marker: null,
        cwd: process.cwd(),
        value: 'preserved',
      });
      expect(Buffer.concat(stderr).toString()).toBe('relayed\n');
    } finally {
      await server.close();
    }
  });

  // On Windows, Bun keeps a process's event loop alive after it spawns a detached child with
  // file stdio, so a test process that runs the broker in-process never exits and hangs its
  // test group. The real broker and CLI end through an explicit exit and are not affected.
  it.skipIf(process.platform === 'win32')(
    'starts each trigger executor command detached with its log and answers once it has started',
    async () => {
      // A trigger executor is another run's owner, so the broker must not tie it to the
      // relay: it answers 0 on spawn, while the stub itself exits 3.
      const pipe = brokerPipe();
      const program = stubProgram();
      const server = await serveRunJobEscape(pipe, program);
      const logs = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-executor-log-')));
      const log = join(logs, 'run.log');
      try {
        const commands: TriggerExecutorCommand[] = [
          { kind: 'execute', requestId: 'request-id', hostId: 'host-id' },
          // The run-end hand-off to an engine the install replaced during the run.
          { kind: 'drain', hostId: 'host-id' },
        ];
        for (const command of commands) {
          const commandLog = join(logs, `${command.kind}.log`);
          expect(
            await relayOutsideRunJob(
              pipe,
              {
                argv: [...program, ...triggerExecutorArgs(command)],
                cwd: process.cwd(),
                env: {
                  ...process.env,
                  [RUN_JOB_ESCAPE_ENV]: pipe,
                  ARCHON_RELAY_TEST: 'preserved',
                },
                log: commandLog,
              },
              { stdout: async () => {}, stderr: async () => {} }
            )
          ).toBe(0);
          let output = '';
          for (let tries = 0; !output.includes('relayed') && tries < 200; tries++) {
            await Bun.sleep(25);
            output = existsSync(commandLog) ? readFileSync(commandLog, 'utf8') : '';
          }
          expect(JSON.parse(output.split('\n')[0] ?? '')).toEqual({
            marker: null,
            cwd: process.cwd(),
            value: 'preserved',
          });
        }
        for (const argv of [
          [...program, 'trigger', 'fire', 'request-id', '--host', 'host-id'],
          [...program, 'start', 'execute', 'request-id'],
          [...program, 'start', 'execute', 'request-id', '--host', 'host-id', '--extra'],
          [...program, 'trigger', 'fire', '--host', 'host-id'],
          [...program, 'trigger', 'drain', '--host', 'host-id', '--extra'],
          [...program, 'trigger', 'drain', '--host', '-x'],
          [...program, 'trigger', 'drain', 'host-id'],
          [...program, 'workflow', 'resume', '--run', 'run-id'],
        ]) {
          const [command, ...args] = argv;
          if (command === undefined) throw new Error('Empty test invocation');
          await expect(
            relayOutsideRunJob(pipe, { argv: [command, ...args], cwd: process.cwd(), env: {}, log })
          ).rejects.toThrow('Only this CLI');
        }
        await expect(
          relayOutsideRunJob(pipe, {
            argv: [...program, 'start', 'execute', 'request-id', '--host', 'host-id'],
            cwd: process.cwd(),
            env: {},
          })
        ).rejects.toThrow('Only this CLI');
      } finally {
        await server.close();
      }
    }
  );

  for (const channel of ['BUN_OPTIONS', 'bunfig.toml']) {
    it(`blocks ${channel} preloads when starting the real broker`, async () => {
      const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-broker-preload-')));
      const marker = join(dir, 'unowned-preload');
      const preload = join(dir, 'preload.ts');
      writeFileSync(
        preload,
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'unowned'); process.exit(23);`
      );
      if (channel === 'bunfig.toml') {
        writeFileSync(join(dir, 'bunfig.toml'), 'preload = ["./preload.ts"]');
      }
      const owner = join(dir, 'owner.ts');
      writeFileSync(
        owner,
        `
        import { archonCliInvocation } from ${JSON.stringify(require.resolve('@archon/paths/cli-command'))};
        import { startRunJobEscapeBroker } from ${JSON.stringify(require.resolve('@archon/paths/run-job-broker'))};
        process.env.BUN_OPTIONS = ${JSON.stringify(channel === 'BUN_OPTIONS' ? `--preload ${preload}` : '')};
        await startRunJobEscapeBroker(archonCliInvocation());
        process.exit(0);
      `
      );
      const child = Bun.spawn([process.execPath, RUN_JOB_ESCAPE_BUN_CONFIG_ARG, owner], {
        cwd: dir,
        env: { ...process.env, BUN_OPTIONS: '', ARCHON_TELEMETRY_DISABLED: '1' },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(exit, stdout + stderr).toBe(0);
      expect(existsSync(marker)).toBe(false);
    });
  }

  it('keeps serving after one connection fails', async () => {
    const pipe = brokerPipe();
    const program = stubProgram();
    let failFirst = true;
    // A launcher killed mid-invocation surfaces on the broker as an error on its connection.
    const server = createServer(socket => {
      acceptRelayConnection(socket, program);
      if (failFirst) {
        failFirst = false;
        socket.emit('error', new Error('write EPIPE'));
      }
    });
    await new Promise<void>(resolveListen => server.listen(pipe, resolveListen));
    try {
      const relay = (): Promise<number> =>
        relayOutsideRunJob(
          pipe,
          {
            argv: [...program, 'workflow', 'resume', '--run', 'run-id'],
            cwd: process.cwd(),
            env: {},
          },
          { stdout: async () => {}, stderr: async () => {} }
        );
      await expect(relay()).rejects.toThrow();
      expect(await relay()).toBe(3);
    } finally {
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    }
  });

  it('rejects commands outside the trusted CLI detached-run prefix at the broker', async () => {
    const program = stubProgram();
    const pipe = brokerPipe();
    const server = await serveRunJobEscape(pipe, program);
    const refused = [
      [process.execPath, '-e', 'process.exit(0)'],
      ['another-executable', ...program.slice(1), 'workflow', 'resume', '--run', 'run-id'],
      [process.execPath, 'another-cli.ts', 'workflow', 'resume', '--run', 'run-id'],
      [
        process.execPath,
        '--eval',
        'process.exit(0)',
        ...program.slice(1),
        'workflow',
        'resume',
        '--run',
        'run-id',
      ],
      [...program, 'trigger', 'fire', 'request-id'],
      ...['answer', 'cancel', 'abandon', 'wake', 'unknown'].map(action => [
        ...program,
        'workflow',
        action,
        'run-id',
      ]),
      // A start drains into an executor the CLI hands to the broker itself.
      [...program, 'workflow', 'run', '--workflow', 'build', '--project', 'p', '--no-follow'],
    ];
    try {
      for (const argv of refused) {
        const [command, ...args] = argv;
        if (command === undefined) throw new Error('Empty test invocation');
        await expect(
          relayOutsideRunJob(pipe, {
            argv: [command, ...args],
            cwd: process.cwd(),
            env: {},
          })
        ).rejects.toThrow('Only this CLI');
      }
    } finally {
      await server.close();
    }
  });

  it('uses the real CLI prefix by default', async () => {
    const pipe = brokerPipe();
    const server = await serveRunJobEscape(pipe);
    try {
      expect(
        await relayOutsideRunJob(
          pipe,
          {
            argv: [...archonCliInvocation(), 'workflow', 'resume', '--help'],
            cwd: process.cwd(),
            env: { ...process.env, ARCHON_TELEMETRY_DISABLED: '1' },
          },
          { stdout: async () => {}, stderr: async () => {} }
        )
      ).toBe(0);
      await expect(
        relayOutsideRunJob(pipe, {
          argv: [...stubProgram(), 'workflow', 'resume', '--run', 'run-id'],
          cwd: process.cwd(),
          env: {},
        })
      ).rejects.toThrow('Only this CLI');
    } finally {
      await server.close();
    }
  });

  for (const channel of ['BUN_OPTIONS', 'bunfig.toml']) {
    it(`blocks ${channel} preloads with the real CLI prefix`, async () => {
      const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-preload-')));
      const preload = join(dir, 'preload.ts');
      writeFileSync(preload, 'process.exit(23);');
      const env = { ...process.env, ARCHON_TELEMETRY_DISABLED: '1', BUN_OPTIONS: '' };
      if (channel === 'BUN_OPTIONS') env.BUN_OPTIONS = `--preload ${preload}`;
      else writeFileSync(join(dir, 'bunfig.toml'), 'preload = ["./preload.ts"]');
      const pipe = brokerPipe();
      const server = await serveRunJobEscape(pipe);
      try {
        expect(
          await relayOutsideRunJob(
            pipe,
            {
              argv: [...archonCliInvocation(), 'workflow', 'resume', '--help'],
              cwd: dir,
              env,
            },
            { stdout: async () => {}, stderr: async () => {} }
          )
        ).toBe(0);
      } finally {
        await server.close();
      }
    });
  }

  it('keeps project preloads out of the detached executor until it owns the run', async () => {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-executor-preload-')));
    const home = join(dir, 'home');
    const marker = join(dir, 'unowned-preload');
    const ready = join(dir, 'node-ready');
    mkdirSync(home);
    mkdirSync(join(dir, '.archon', 'workflows'), { recursive: true });
    writeFileSync(join(home, 'config.yaml'), 'store: files\n');
    writeFileSync(join(dir, 'bunfig.toml'), 'preload = ["./preload.ts"]');
    writeFileSync(
      join(dir, 'preload.ts'),
      `if (process.env.ARCHON_DETACHED_RUN_OWNER === '1') { require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'unowned'); process.exit(23); }`
    );
    writeFileSync(
      join(dir, '.archon', 'workflows', 'hold.yaml'),
      `name: hold
description: Detached executor preload fixture
worktree:
  enabled: false
nodes:
  - id: hold
    runtime: bun
    script: ${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(ready)}, 'ready'); setInterval(() => {}, 1000);`)}
`
    );
    const store = await createFileWorkflowStore({ root: join(home, 'store') });
    const env = cliEnv(home);
    addFolderProject(env, dir, 'hold');
    const pipe = brokerPipe();
    const server = await serveRunJobEscape(pipe);
    let runId: string | undefined;
    try {
      // A start made inside a Windows run hands its executor to the run's broker.
      const child = Bun.spawn(
        [
          process.execPath,
          CLI_PATH,
          ...['workflow', 'run', '--workflow', 'hold', '--project', 'hold'],
          ...['--no-follow', '--json'],
        ],
        { cwd: dir, env: { ...env, [RUN_JOB_ESCAPE_ENV]: pipe }, stdout: 'pipe', stderr: 'pipe' }
      );
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(existsSync(marker)).toBe(false);
      expect(exit, stdout + stderr).toBe(0);
      const ack: { runId: string } = JSON.parse(stdout);
      runId = ack.runId;
      const deadline = Date.now() + 15_000;
      while (!existsSync(ready) || (await probeRunOwner(runId)) !== 'answers') {
        if (Date.now() >= deadline) throw new Error('Detached executor did not claim its owner');
        await Bun.sleep(25);
      }
      expect((await store.getWorkflowRun(runId))?.status).toBe('running');
      expect(existsSync(marker)).toBe(false);
      await (await requestDetachedRunStop(runId)).stop();
      runId = undefined;
    } finally {
      if (runId && (await probeRunOwner(runId)) === 'answers') {
        await (await requestDetachedRunStop(runId)).stop();
      }
      await server.close();
    }
  }, 30_000);

  it('launches a detached source CLI with a relative Bun config and a different --cwd', async () => {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-relative-bun-config-')));
    const project = join(dir, 'project');
    const home = join(dir, 'home');
    const marker = join(project, 'executed');
    mkdirSync(home);
    mkdirSync(join(project, '.archon', 'workflows'), { recursive: true });
    writeFileSync(join(dir, 'config.toml'), '');
    writeFileSync(join(home, 'config.yaml'), 'store: files\n');
    writeFileSync(
      join(project, '.archon', 'workflows', 'finish.yaml'),
      `name: finish
description: Relative Bun config fixture
worktree:
  enabled: false
nodes:
  - id: finish
    runtime: bun
    script: ${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'done');`)}
`
    );
    const env = cliEnv(home);
    addFolderProject(env, project, 'finish');
    const child = Bun.spawn(
      [
        process.execPath,
        '--config=./config.toml',
        CLI_PATH,
        ...['workflow', 'run', '--workflow', 'finish', '--project', 'finish'],
        ...['--no-follow', '--json', '--cwd', project],
      ],
      { cwd: dir, env, stdout: 'pipe', stderr: 'pipe' }
    );
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exit, stdout + stderr).toBe(0);
    const ack: { runId: string } = JSON.parse(stdout);
    const store = await createFileWorkflowStore({ root: join(home, 'store') });
    const deadline = Date.now() + 15_000;
    while ((await store.getWorkflowRun(ack.runId))?.status !== 'completed') {
      if (Date.now() >= deadline) throw new Error('Detached executor did not complete');
      await Bun.sleep(25);
    }
    expect(existsSync(marker)).toBe(true);
  }, 30_000);

  it('kills a broker that never becomes ready and reports its stderr', async () => {
    const broker = await bootBrokerStub(
      "console.error('startup stuck'); setInterval(() => {}, 1000)"
    );
    const exited = new Promise<void>(resolve => broker.once('exit', () => resolve()));
    try {
      const ready = waitForRunJobEscapeBroker(broker, 500);
      broker.stdin.write('start');
      await expect(ready).rejects.toThrow('startup stuck');
      expect(broker.killed).toBe(true);
      await exited;
    } finally {
      broker.kill();
    }
  });

  it('reports an early broker exit with stderr', async () => {
    const broker = await bootBrokerStub("console.error('startup failed'); process.exit(7)");
    const ready = waitForRunJobEscapeBroker(broker, 1_000);
    broker.stdin.write('start');
    await expect(ready).rejects.toThrow('startup failed');
  });

  it('clears the startup deadline when the broker becomes ready', async () => {
    const broker = await bootBrokerStub(
      "console.log('ready'); setTimeout(() => process.exit(0), 200)"
    );
    const exited = new Promise<number | null>(resolve => broker.once('exit', resolve));
    const ready = waitForRunJobEscapeBroker(broker, 100);
    broker.stdin.write('start');
    await ready;
    expect(await exited).toBe(0);
    expect(broker.killed).toBe(false);
  });

  it('parses back every trigger executor command it renders', () => {
    const commands: TriggerExecutorCommand[] = [
      { kind: 'execute', requestId: 'request-id', hostId: 'host-id' },
      { kind: 'drain', hostId: 'host-id' },
      { kind: 'wake' },
    ];
    for (const command of commands)
      expect(parseTriggerExecutorArgs(triggerExecutorArgs(command))).toEqual(command);
  });

  it('relays only detached launches', () => {
    // A resume always continues its run in a detached owner.
    expect(isDetachedLaunch(['workflow', 'resume', '--run', 'run-id'])).toBe(true);
    expect(isDetachedLaunch(['workflow', 'run', '--workflow', 'build', '--no-follow'])).toBe(false);
    expect(isDetachedLaunch(['workflow', 'answer', '--ref', 'r:p'])).toBe(false);
    expect(isDetachedLaunch(['workflow', 'run', 'resume'])).toBe(false);
    expect(isDetachedLaunch(['trigger', 'fire', 'resume'])).toBe(false);
  });
});

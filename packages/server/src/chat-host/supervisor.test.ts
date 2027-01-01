import { afterEach, expect, test, mock, setSystemTime } from 'bun:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { processHasExited, removeTempTree, testTimeout } from '@archon/paths/test-utils';
import { descriptor } from './fixtures/descriptor';
import type { ConnectedChat } from '@archon/chat-contract';
import { ChatPluginUnavailableError } from './platform';

const records: string[] = [];
const log = (data: unknown, event: string) => {
  records.push(JSON.stringify({ data, event }));
};
mock.module('@archon/paths', () => ({
  createLogger: () => ({ info: log, warn: log, error: log, debug: log }),
}));
const { ChatSupervisor } = await import('./supervisor');
const running: InstanceType<typeof ChatSupervisor>[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map(supervisor => supervisor.stop()));
  await Promise.all(roots.splice(0).map(removeTempTree));
  records.length = 0;
});
async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + testTimeout(10_000);
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Condition did not become true');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
async function fixture(mode: string, graceMs = 50) {
  const root = await mkdtemp(join(tmpdir(), 'chat-process-'));
  roots.push(root);
  const file = join(root, 'pids');
  let live = false;
  const supervisor = new ChatSupervisor(
    {
      descriptor,
      argv: [process.execPath, join(import.meta.dir, 'fixtures/plugin.ts'), mode, file],
    },
    () => {},
    state => {
      live = state === 'live';
    },
    {
      graceMs,
      backoffMs: 20,
      maxBackoffMs: 80,
      requestTimeoutMs: 500,
    }
  );
  running.push(supervisor);
  supervisor.start();
  const pids = async () =>
    (await readFile(file, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
  return { supervisor, live: () => live, pids, file };
}

test.each(['crash', 'retry'])(
  '%s restarts with capped exponential backoff',
  async mode => {
    records.length = 0;
    const { supervisor, pids, live } = await fixture(mode);
    if (mode === 'crash') {
      for (let attempt = 0; attempt < 3; attempt++) {
        await until(live);
        await expect(
          supervisor.request(connection =>
            connection.send({ conversationId: 'thread', text: 'hello' })
          )
        ).rejects.toBeInstanceOf(ChatPluginUnavailableError);
        await until(async () => (await pids()).length >= attempt + 2);
      }
    }
    await until(async () => (await pids()).length >= 4);
    await supervisor.stop();
    const delays = records
      .filter(record => record.includes('restart_scheduled'))
      .map(record => JSON.parse(record).data.delayMs);
    expect(delays.slice(0, 3)).toEqual([20, 40, 80]);
    expect(records.join('\n')).not.toContain('SECRET_TOKEN');
    expect(records.join('\n')).not.toContain('USER_MESSAGE');
  },
  testTimeout(25_000)
);

test(
  'a sustained connection resets restart backoff after quick failures',
  async () => {
    try {
      const { supervisor, live, pids } = await fixture('crash');
      for (let attempt = 0; attempt < 3; attempt++) {
        await until(live);
        if (attempt === 2) setSystemTime(new Date(Date.now() + 60_000));
        const pid = Number((await pids())[attempt]);
        process.kill(pid, 'SIGTERM');
        await until(
          () => records.filter(record => record.includes('restart_scheduled')).length > attempt
        );
      }
      await supervisor.stop();
      const delays = records
        .filter(record => record.includes('restart_scheduled'))
        .map(record => JSON.parse(record).data.delayMs);
      expect(delays).toEqual([20, 40, 20]);
    } finally {
      setSystemTime();
    }
  },
  testTimeout(10_000)
);

test(
  'non-retryable starts and changed descriptors remain failed',
  async () => {
    for (const mode of ['nonretry', 'mismatch', 'protocol']) {
      const { supervisor, pids } = await fixture(mode);
      await until(() => records.some(record => record.includes('chat.plugin.closed')));
      if (mode === 'protocol')
        expect(records.map(record => JSON.parse(record))).toContainEqual({
          event: 'chat.plugin.failed',
          data: {
            plugin: descriptor.id,
            retryable: false,
            hostProtocol: 'archon-chat/1',
            pluginProtocol: 'archon-chat/2',
          },
        });
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(await pids()).toHaveLength(1);
      await expect(
        supervisor.request(connection =>
          connection.send({ conversationId: 'thread', text: 'hello' })
        )
      ).rejects.toBeInstanceOf(ChatPluginUnavailableError);
      await supervisor.stop();
      records.length = 0;
    }
  },
  testTimeout(5_000)
);

test(
  'repeated send timeouts restart a hung plugin',
  async () => {
    const { supervisor, live, pids } = await fixture('hang');
    await until(live);
    for (let i = 0; i < 2; i++) {
      await expect(
        supervisor.request(connection =>
          connection.send({ conversationId: 'thread', text: 'private' })
        )
      ).rejects.toBeInstanceOf(ChatPluginUnavailableError);
      if (i === 0)
        await supervisor.runEvent({ type: 'terminal', runId: 'run', status: 'completed' });
    }
    await until(async () => (await pids()).length >= 2);
  },
  testTimeout(5_000)
);

test(
  'shutdown terminates the recorded process and its descendant',
  async () => {
    const { supervisor, live, pids } = await fixture('descendant');
    await until(live);
    await until(async () => (await pids()).length === 2);
    const ids = (await pids()).map(value => Number(value.replace('child:', '')));
    await supervisor.stop();
    expect(live()).toBe(false);
    await until(() => ids.every(processHasExited));
  },
  testTimeout(15_000)
);

test(
  'a plugin that exits by itself and leaves a child holding its output leaves nothing running',
  async () => {
    // A grace longer than the test: waiting it out for the child's output would fail it.
    const { supervisor, live, pids } = await fixture('leaves-descendant', 60_000);
    await until(live);
    await until(async () => (await pids()).length === 2);
    const ids = (await pids()).map(value => Number(value.replace('child:', '')));
    await supervisor.stop();
    expect(ids.every(processHasExited)).toBe(true);
  },
  testTimeout(15_000)
);

test(
  'a plugin whose owner is killed ends with its child',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'chat-owner-'));
    roots.push(root);
    const file = join(root, 'pids');
    const argv = [
      process.execPath,
      join(import.meta.dir, 'fixtures/plugin.ts'),
      'descendant',
      file,
    ];
    // The owner is the subject: a separate process that is killed without any cleanup.
    const owner = Bun.spawn(
      [
        process.execPath,
        '-e',
        `const { ChatSupervisor } = await import(${JSON.stringify(join(import.meta.dir, 'supervisor.ts'))});
         const { descriptor } = await import(${JSON.stringify(join(import.meta.dir, 'fixtures/descriptor.ts'))});
         new ChatSupervisor({ descriptor, argv: ${JSON.stringify(argv)} }, () => {}, () => {}).start();
         setInterval(() => {}, 1000);`,
      ],
      { stdout: 'ignore', stderr: 'inherit' }
    );
    const pids = async () =>
      (await readFile(file, 'utf8').catch(() => ''))
        .split('\n')
        .filter(Boolean)
        .map(value => Number(value.replace('child:', '')));
    try {
      await until(async () => (await pids()).length === 2);
      expect((await pids()).some(processHasExited)).toBe(false);
      owner.kill('SIGKILL');
      await until(async () => (await pids()).every(processHasExited));
    } finally {
      owner.kill('SIGKILL');
      for (const pid of await pids()) if (!processHasExited(pid)) process.kill(pid, 'SIGKILL');
    }
  },
  testTimeout(15_000)
);

test('handlers are installed before chat/start can send traffic', async () => {
  const pair = { inbound: false, action: false };
  const supervisor = new ChatSupervisor(
    {
      descriptor,
      argv: [process.execPath, join(import.meta.dir, 'fixtures/plugin.ts'), 'traffic'],
    },
    (connection: ConnectedChat) => {
      connection.onInbound(() => {
        pair.inbound = true;
        return { status: 'accepted' };
      });
      connection.onRunAction(() => {
        pair.action = true;
        return { status: 'refused', message: 'test' };
      });
    },
    () => {},
    { graceMs: 50 }
  );
  running.push(supervisor);
  supervisor.start();
  await until(() => records.some(record => record.includes('chat.plugin.started')));
  await supervisor.request(connection =>
    connection.send({ conversationId: 'thread', text: 'hello' })
  );
  expect(pair).toEqual({ inbound: true, action: true });
});

test('remote send errors expose only the typed RPC code, never plugin prose', async () => {
  const { supervisor, live } = await fixture('senderror');
  await until(live);
  await expect(
    supervisor.request(connection => connection.send({ conversationId: 'thread', text: 'private' }))
  ).rejects.toBeInstanceOf(ChatPluginUnavailableError);
  expect(records.some(record => record.includes('rpcCode'))).toBe(true);
  expect(records.join('\n')).not.toContain('SECRET_TOKEN');
  expect(records.join('\n')).not.toContain('USER_MESSAGE');
});

test(
  'send deadlines do not bound subprocess initialization',
  async () => {
    const { supervisor, live, pids } = await fixture('slow-bootstrap');
    await until(live);
    expect(await pids()).toHaveLength(1);
    await supervisor.request(connection =>
      connection.send({ conversationId: 'thread', text: 'hello' })
    );
  },
  testTimeout(15_000)
);

// @archon-test-isolated
// @archon-test-scheduled
// Scheduled-only: its real processes (CLI fires, detached owners, the polling recipes' server,
// webhook ingress) take it over the 10 s budget of a normal run.
/**
 * The trigger behaviour whose subject is a process: the CLI's argv, exit status and stdout
 * receipt; a detached `trigger execute` owner that is killed, signalled, cancelled or
 * abandoned; the published polling recipes; and webhook ingress, whose script imports the
 * server package this one does not depend on. The commands around each process run in this
 * process. What needs no process is proved in trigger.integration.spec.ts.
 */
import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { getRunArtifactsDirForRoot } from '@archon/paths';
import { triggerConfigSchema } from '@archon/workflows/schemas/resource-start';
import { eventSourceFileSchema } from '@archon/core/workflows/event-files';
import { writeEventFiles } from '@archon/core/workflows/event-files.test-fixture';
import { isTerminalRunStatus } from '@archon/workflows/schemas/workflow-run';
import { CancelRefusedError } from '@archon/core/operations/workflow-operations';
import { createSqlWorkflowOperations } from '@archon/core/workflows/sql-host';
import {
  type RequestRow,
  type RunRow,
  activeRuns,
  cliPath,
  drain,
  execute,
  heldTriggerRun,
  inProcess,
  readRows,
  registerTriggerScratch,
  runProcess,
  tempRoots,
  waitFor,
  workflow,
} from '../test-support/trigger-scratch';
import { triggerCommand } from './trigger';
import { validateWorkflowsCommand } from './validate';
import { operatorOperationCommand } from './operator-operations';
import { processHasExited } from '@archon/paths/test-utils';
import { isPidProvablyGone } from '@archon/paths/process-owner';

registerTriggerScratch();

function readRecordedPids(pidFile: string): [owner: number, node: number] | undefined {
  if (!existsSync(pidFile)) return undefined;
  const record = readFileSync(pidFile, 'utf8');
  // The shell's terminating newline publishes the complete owner/node pair.
  const match = /^([1-9]\d*) ([1-9]\d*)\n$/.exec(record);
  if (!match || match[0] !== record) return undefined;
  const owner = Number(match[1]);
  const node = Number(match[2]);
  return Number.isSafeInteger(owner) && Number.isSafeInteger(node) ? [owner, node] : undefined;
}

function stagedPidWriter(pidFile: string): string {
  return `node_pid=$$; echo "$PPID $$" > '${pidFile}.ready'; printf '%s %s' "$PPID" "\${node_pid:0:1}" > '${pidFile}'; while [ ! -f '${pidFile}.publish' ]; do sleep 0.025; done; printf '%s\\n' "\${node_pid:1}" >> '${pidFile}'; exec sleep 60`;
}

async function publishPidsAfterConsumerWaits(
  pidFile: string,
  consumer: Promise<[owner: number, node: number]>
): Promise<[owner: number, node: number]> {
  const expected = await waitFor(
    () => readRecordedPids(`${pidFile}.ready`),
    'node to prepare its complete PID pair'
  );
  await waitFor(
    () =>
      existsSync(pidFile) &&
      readFileSync(pidFile, 'utf8') === `${expected[0]} ${String(expected[1])[0]}`
        ? true
        : undefined,
    'node to pause with a positive partial second PID'
  );
  let consumed = false;
  const result = consumer.then(pids => {
    consumed = true;
    return pids;
  });
  try {
    // Allow several consumer polls while the shell is held at the publication gate.
    await Bun.sleep(100);
    expect(consumed).toBe(false);
    if (process.platform !== 'win32') expect(processHasExited(expected[0])).toBe(false);
  } finally {
    writeFileSync(`${pidFile}.publish`, '');
  }
  const pids = await result;
  expect(pids).toEqual(expected);
  return pids;
}

/** Starts `entry` (the CLI, or a webhook ingress script) as its own process. */

describe('trigger durable execution', () => {
  test('a killed launch records no failure and continues to hold its slot', async () => {
    const fixture = await heldTriggerRun('killed-preparation');
    const ready = join(fixture.projectRoot, 'ready.json');
    // The fixture fires twice and blocks the admitted start's preparation until it is killed.
    const child = Bun.spawn(
      [
        process.execPath,
        resolve(import.meta.dir, '../test-support/fixtures/held-trigger-preparation.ts'),
        fixture.configPath,
        ready,
        fixture.hostId,
      ],
      {
        cwd: fixture.projectRoot,
        env: { ...process.env, ARCHON_HOME: fixture.archonHome, DATABASE_URL: '' },
        stdout: 'ignore',
        stderr: 'pipe',
      }
    );
    const stderr = new Response(child.stderr).text();
    try {
      const requestId = await waitFor(() => {
        if (child.exitCode !== null) throw new Error('Preparation fixture exited');
        return existsSync(ready)
          ? (JSON.parse(readFileSync(ready, 'utf8')) as { requestId: string }).requestId
          : undefined;
      }, 'owned preparation to block');
      const before = fixture.runs()[0];
      expect(before?.status).toBe('pending');
      expect(fixture.requests().map(row => row.status)).toEqual(['admitted', 'queued']);
      child.kill('SIGKILL');
      await child.exited;
      expect(fixture.runs()[0]).toEqual(before);
      await inProcess(fixture.archonHome, async host => {
        expect(await drain(host, fixture.hostId)).toEqual([]);
      });
      const { stdout } = await inProcess(fixture.archonHome, host =>
        triggerCommand(host, 'inspect', [requestId], {})
      );
      expect(fixture.requests().map(row => row.status)).toEqual(['admitted', 'queued']);
      expect(JSON.parse(stdout).run).toMatchObject({
        id: requestId,
        status: 'pending',
        error: null,
      });
      expect(
        readRows(
          fixture.archonHome,
          "SELECT id FROM remote_agent_workflow_events WHERE event_type='workflow_failed'"
        )
      ).toEqual([]);
    } catch (error) {
      child.kill('SIGKILL');
      await child.exited;
      throw new Error(`${String(error)}\n${await stderr}`);
    } finally {
      child.kill('SIGKILL');
      await child.exited;
    }
  }, 30_000);

  // The process boundary of `trigger fire`: argv reaches the fire, a refusal exits non-zero,
  // the receipt is the stdout, and the admitted start runs in a detached `trigger execute`.
  test('the CLI maps trigger fire flags from argv, prints its receipt and detaches the admitted run', async () => {
    const fixture = await heldTriggerRun('argv');
    writeFileSync(
      fixture.workflowPath,
      'name: argv-proof\ndescription: argv proof.\nmutates_checkout: false\ninputs:\n  key:\n    required: true\n  source:\n    required: true\nnodes:\n  - id: done\n    bash: echo done\n'
    );
    const cli = (args: string[], expectSuccess?: boolean) =>
      runProcess(
        cliPath,
        fixture.projectRoot,
        fixture.archonHome,
        ['trigger', 'fire', '--binding', fixture.configPath, ...args],
        expectSuccess
      );

    const refused = await cli(['--item', 'x', '--no-item'], false);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain('--item and --no-item are mutually exclusive');
    expect(fixture.requests()).toEqual([]);

    const fired = await cli([
      '--item',
      'urgent',
      '--priority',
      '--input',
      'key=from-argv',
      '--input',
      'source=cli',
      '--delivery-id',
      'argv-1',
    ]);
    const receipt = JSON.parse(fired.stdout) as { deliveryId: string; itemKey: string };
    expect(receipt).toMatchObject({ deliveryId: 'argv-1', itemKey: 'urgent' });
    const run = await waitFor(() => {
      const row = fixture.runs()[0];
      if (row && !isTerminalRunStatus(row.status)) activeRuns.add(row.id);
      return row?.status === 'completed' ? row : undefined;
    }, 'the detached run to complete');
    activeRuns.delete(run.id);
    expect(JSON.parse(run.metadata).inputs).toEqual({ key: 'from-argv', source: 'cli' });
    expect(
      readRows<{ key: string }>(
        fixture.archonHome,
        `SELECT i.key FROM remote_agent_item_priorities p
           JOIN remote_agent_items i ON i.id = p.item_id`
      )
    ).toEqual([{ key: 'urgent' }]);
  }, 30_000);

  test.skipIf(process.platform === 'win32')(
    'published polling recipes distinguish delimiter collisions and replay on both hosts',
    async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-poll-recipes-')));
      tempRoots.push(root);
      const archonHome = join(root, 'home');
      const projectRoot = join(root, 'project');
      const workflowsDir = join(projectRoot, '.archon', 'workflows');
      mkdirSync(workflowsDir, { recursive: true });
      expect(await Bun.spawn(['git', 'init', '-q'], { cwd: projectRoot }).exited).toBe(0);
      // Pack settings are read from the base branch, which exists once something is committed.
      const commit = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit'];
      expect(
        await Bun.spawn(['git', ...commit, '-q', '--allow-empty', '-m', 'init'], {
          cwd: projectRoot,
        }).exited
      ).toBe(0);
      const packagesRoot = resolve(import.meta.dir, '../../..');
      const guide = readFileSync(
        join(packagesRoot, 'docs-web/src/content/docs/guides/workflow-triggers.md'),
        'utf8'
      );
      const section = guide
        .split('## Poll a system that cannot send webhooks')[1]
        ?.split('## Preparation')[0];
      if (!section) throw new Error('Polling guide section missing');
      const yaml = section.match(/```yaml\n([\s\S]*?)```/)?.[1];
      const configJson = section.match(/```json\n([\s\S]*?)```/)?.[1];
      const scripts = [...section.matchAll(/```bash\n(#!\/bin\/sh[\s\S]*?)```/g)].map(
        match => match[1]
      );
      expect(scripts).toHaveLength(2);
      if (!yaml || !configJson) throw new Error('Polling workflow or config missing');
      writeFileSync(join(workflowsDir, 'process-order.yaml'), yaml);
      const validation = await inProcess(archonHome, async () => {
        expect(
          await validateWorkflowsCommand(projectRoot, 'process-order', true, process.env)
        ).toBe(0);
      });
      expect(
        (JSON.parse(validation.stdout) as { results: [{ issues: unknown[] }] }).results[0].issues
      ).toEqual([]);
      const identity = await inProcess(archonHome, host => triggerCommand(host, 'whoami', [], {}));
      const { runAsUserId } = JSON.parse(identity.stdout) as { runAsUserId: string };
      const config = triggerConfigSchema.parse(JSON.parse(configJson));
      config.binding.runAsUserId = runAsUserId;
      config.binding.launch.cwd = projectRoot;
      // The server recipe defers to the guide's Standard Webhooks source; only
      // installation-local values are replaced.
      const webhookFiles = [
        ...(guide
          .split('## Start workflows from any signed webhook')[1]
          ?.split('### Sign a delivery')[0]
          ?.matchAll(/```json\n([\s\S]*?)```/g) ?? []),
      ].map(([, text = '']): unknown => JSON.parse(text));
      const webhookSource = eventSourceFileSchema.parse(webhookFiles[0]);
      const { signingSecretEnv } = z
        .object({ signingSecretEnv: z.string() })
        .loose()
        .parse(webhookSource.config);
      const { binding } = z
        .object({ binding: z.looseObject({ bindingId: z.string(), launch: z.looseObject({}) }) })
        .parse(webhookFiles[1]);
      const webhookBinding = {
        ...binding,
        runAsUserId,
        launch: { ...binding.launch, cwd: projectRoot },
      };
      const configPath = join(root, 'trigger.json');
      writeFileSync(configPath, JSON.stringify(config));
      const shellQuote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";
      const wrapper = join(root, 'archon');
      writeFileSync(
        wrapper,
        `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(cliPath)} "$@"\n`,
        { mode: 0o700 }
      );
      const cliScript = join(root, 'cli-poll.sh');
      const serverScript = join(root, 'server-poll.sh');
      writeFileSync(
        cliScript,
        scripts[0]
          .replaceAll('/opt/archon/bin/archon', shellQuote(wrapper))
          .replaceAll('/srv/archon/polled-orders.json', shellQuote(configPath))
      );
      writeFileSync(serverScript, scripts[1]);
      const items = [
        { id: 'order-123', version: '1' },
        { id: 'a@b', version: 'c' },
        { id: 'a', version: 'b@c' },
      ];
      const portPath = join(root, 'port');
      const fixturePath = join(root, 'server.ts');
      writeFileSync(
        fixturePath,
        `
        import { renameSync } from 'node:fs';
        import { createSqlWorkflowHost } from ${JSON.stringify(join(packagesRoot, 'core/src/workflows/sql-host.ts'))};
        import createSource from ${JSON.stringify(join(packagesRoot, 'adapters/src/sources/standard-webhooks/source-plugin.ts'))};
        import { SourceReceiptDigestConflictError } from ${JSON.stringify(join(packagesRoot, 'workflows/src/resource-start-store.ts'))};
        const host = createSqlWorkflowHost();
        const source = await createSource({ sourceInstanceId: ${JSON.stringify(webhookSource.sourceInstanceId)}, config: ${JSON.stringify(webhookSource.config)}, bindings: [{ binding: ${JSON.stringify(webhookBinding)} }] });
        const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
          if (new URL(request.url).pathname === '/items') return Response.json(${JSON.stringify(items)});
          const result = await source.receive({ body: await request.text(), headers: Object.fromEntries(request.headers), receivedAt: new Date().toISOString() });
          if (result.status === 'rejected') return new Response('Invalid signature', { status: 401 });
          try {
            return new Response(JSON.stringify(await host.deps.store.acceptStartReceipt(result.acceptance)) + '\\n');
          } catch (error) {
            if (error instanceof SourceReceiptDigestConflictError) return new Response('Delivery conflict', { status: 409 });
            throw error;
          }
        }});
        await Bun.write(${JSON.stringify(`${portPath}.tmp`)}, String(server.port));
        renameSync(${JSON.stringify(`${portPath}.tmp`)}, ${JSON.stringify(portPath)});
      `
      );
      const env = {
        ...process.env,
        ARCHON_HOME: archonHome,
        DATABASE_URL: '',
        TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32),
        [signingSecretEnv]: 'whsec_' + Buffer.from('recipe-test-key').toString('base64'),
      };
      const server = Bun.spawn([process.execPath, fixturePath], {
        cwd: projectRoot,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const serverOutput = new Response(server.stderr).text();
      try {
        const port = await waitFor(
          () => (existsSync(portPath) ? readFileSync(portPath, 'utf8') || undefined : undefined),
          'recipe fixture port'
        );
        const runScript = async (
          path: string,
          { syntaxOnly = false, exits = 0 } = {}
        ): Promise<string> => {
          const child = Bun.spawn(['sh', ...(syntaxOnly ? ['-n'] : []), path], {
            cwd: projectRoot,
            env: {
              ...env,
              ORDERS_URL: `http://127.0.0.1:${port}/items`,
              ARCHON_WEBHOOK_URL: `http://127.0.0.1:${port}/webhook`,
            },
            stdout: 'pipe',
            stderr: 'pipe',
          });
          const [code, stdout, stderr] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ]);
          expect(code, stderr || stdout).toBe(exits);
          return stdout;
        };
        await runScript(cliScript, { syntaxOnly: true });
        await runScript(serverScript, { syntaxOnly: true });
        await runScript(cliScript);
        await runScript(cliScript);
        const runs = await waitFor(() => {
          const rows = readRows<RunRow>(
            archonHome,
            'SELECT id,status,metadata,output_root FROM remote_agent_workflow_runs'
          );
          for (const row of rows) if (row.status !== 'completed') activeRuns.add(row.id);
          return rows.length === items.length && rows.every(row => row.status === 'completed')
            ? rows
            : undefined;
        }, 'polled runs to complete');
        expect(
          runs
            .map(row => {
              if (!row.output_root) throw new Error('Polled run has no output root');
              return readFileSync(
                join(getRunArtifactsDirForRoot(row.output_root, row.id), 'order.txt'),
                'utf8'
              ).trim();
            })
            .sort()
        ).toEqual(items.map(item => item.id).sort());
        for (const run of runs) activeRuns.delete(run.id);
        const first = (await runScript(serverScript))
          .trim()
          .split('\n')
          .map(line => JSON.parse(line) as { receiptId: string; replay: boolean });
        const replay = (await runScript(serverScript))
          .trim()
          .split('\n')
          .map(line => JSON.parse(line) as { receiptId: string; replay: boolean });
        expect(first).toHaveLength(items.length);
        expect(replay).toEqual(first.map(result => ({ ...result, replay: true })));
        expect(first.every(result => result.replay === false)).toBe(true);
        for (const source of [config.sourceInstanceId, webhookSource.sourceInstanceId]) {
          const receipts = readRows<{ delivery_id: string; outcome: string }>(
            archonHome,
            `SELECT delivery_id,outcome FROM remote_agent_start_receipts WHERE source_instance_id='${source}'`
          );
          // A guide mapping that no longer resolves against the recipe body records unmatched receipts.
          expect(receipts.map(row => row.outcome)).toEqual(items.map(() => 'matched'));
          const keys = receipts.map(row => row.delivery_id);
          expect(new Set(keys).size).toBe(items.length);
        }
        // A refused order does not stop the orders after it, and fails the script.
        config.sourceInstanceId = 'refused-orders';
        config.binding.launch.workflowName = 'missing';
        writeFileSync(configPath, JSON.stringify(config));
        await runScript(cliScript, { exits: 1 });
        expect(
          readRows(
            archonHome,
            "SELECT id FROM remote_agent_start_receipts WHERE source_instance_id='refused-orders'"
          )
        ).toHaveLength(items.length);
      } finally {
        for (const run of readRows<RunRow>(
          join(archonHome, 'archon.db'),
          'SELECT id,status FROM remote_agent_workflow_runs'
        ))
          if (!isTerminalRunStatus(run.status)) activeRuns.add(run.id);
        server.kill();
        await server.exited;
        const stderr = await serverOutput;
        if (stderr) console.error(stderr);
      }
    },
    60_000
  );

  test('a signed forge delivery replayed after a policy edit keeps its first binding and runs at drain', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-trigger-forge-')));
    tempRoots.push(root);
    const archonHome = join(root, 'home');
    const projectRoot = join(root, 'project');
    const workflowsDir = join(projectRoot, '.archon', 'workflows');
    mkdirSync(workflowsDir, { recursive: true });
    const release = join(root, 'release');
    writeFileSync(release, '');
    writeFileSync(join(workflowsDir, 'queued-trigger-proof.yaml'), workflow('LIVE', release));
    expect(await Bun.spawn(['git', 'init', '-q'], { cwd: projectRoot }).exited).toBe(0);
    const runConfigPath = join(root, 'run-config.json');
    writeFileSync(runConfigPath, JSON.stringify({ env: { TRIGGER_CONFIG_PROOF: 'live-config' } }));
    const identity = await inProcess(archonHome, host => triggerCommand(host, 'whoami', [], {}));
    const { runAsUserId } = JSON.parse(identity.stdout) as { runAsUserId: string };
    const forgeEvents = join(root, 'forge-events');
    const forgeBinding = {
      bindingId: 'pr-opened',
      hostId: 'integration-host',
      runAsUserId,
      resource: 'integration:shared-resource',
      overlap: 'queue',
      launch: {
        cwd: projectRoot,
        workflowName: 'queued-trigger-proof',
        configSource: runConfigPath,
        inputs: { count: 999 },
        isolation: { kind: 'in-place' },
      },
    };
    const packagesRoot = resolve(import.meta.dir, '../../..');
    const pluginInstall = join(root, 'installed-github-plugin');
    const built = await Bun.build({
      entrypoints: [join(packagesRoot, 'adapters/src/forge/github/source-plugin.ts')],
      outdir: pluginInstall,
      target: 'bun',
      naming: 'source-plugin.mjs',
    });
    if (!built.success)
      throw new Error(`Plugin build failed: ${built.logs.map(String).join('\n')}`);
    const modulePath = join(pluginInstall, 'source-plugin.mjs');
    const writeForgeEvents = (count: Record<string, unknown>) =>
      writeEventFiles(
        [
          {
            sourceInstanceId: 'integration-github',
            module: modulePath,
            config: {
              version: 1,
              webhookSecretEnv: 'ARCHON_SOURCE_PLUGIN_TEST_SECRET',
              host: 'github.com',
            },
            bindings: [
              {
                binding: {
                  ...forgeBinding,
                  selector: { kind: 'pr.lifecycle', actions: ['opened'] },
                  inputMapping: { count },
                },
              },
            ],
          },
        ],
        forgeEvents
      );
    await writeForgeEvents({ source: 'field', field: 'subject.number' });
    const ingressScript = join(root, 'receive.ts');
    writeFileSync(
      ingressScript,
      `
      import { createHmac } from 'node:crypto';
      import { OpenAPIHono } from ${JSON.stringify(import.meta.resolve('@hono/zod-openapi'))};
      import { loadTestSourceHost } from ${JSON.stringify(join(packagesRoot, 'core/src/workflows/event-files.test-fixture.ts'))};
      import { registerWebhookSourceRoutes } from ${JSON.stringify(join(packagesRoot, 'server/src/routes/webhooks.ts'))};
      import { closeDatabase } from ${JSON.stringify(join(packagesRoot, 'core/src/db/connection.ts'))};
      import { createSqlWorkflowHost } from ${JSON.stringify(join(packagesRoot, 'core/src/workflows/sql-host.ts'))};
      import { sourceBells } from ${JSON.stringify(join(packagesRoot, 'core/src/db/source-bells.ts'))};
      import { hasStartReceiptForDelivery } from ${JSON.stringify(join(packagesRoot, 'core/src/db/resource-starts.ts'))};
      const workflowHost = createSqlWorkflowHost();
      const host = await loadTestSourceHost(${JSON.stringify(forgeEvents)}, {
        acceptReceipt: workflowHost.deps.store.acceptStartReceipt,
        isKnownUser: async id => (await workflowHost.records.users.getUserById(id)) !== null,
        hasDeliveryReceipt: hasStartReceiptForDelivery,
        getReceipt: workflowHost.deps.store.getStartReceipt,
        bells: sourceBells,
      });
      const app = new OpenAPIHono();
      registerWebhookSourceRoutes(app, host);
      const payload = JSON.stringify({action:'opened',repository:{full_name:'owner/repo'},
        sender:{id:42},pull_request:{number:9,state:'open',head:{sha:'opaque-revision'}}});
      const signature = 'sha256='+createHmac('sha256','test-secret').update(payload).digest('hex');
      const response = await app.request('/webhooks/sources/integration-github', {
        method: 'POST', body: payload, headers: {
          'x-hub-signature-256': signature, 'x-github-delivery': 'delivery-one', 'x-github-event': 'pull_request',
        },
      });
      if(response.status !== 200) throw Error('Not accepted: '+response.status);
      // The body is the delivery: sent again under another id, it is the same one.
      const again = await app.request('/webhooks/sources/integration-github', {
        method: 'POST', body: payload, headers: {
          'x-hub-signature-256': signature, 'x-github-delivery': 'delivery-two', 'x-github-event': 'pull_request',
        },
      });
      if(again.status !== 200) throw Error('Not a replay: '+again.status);
      await closeDatabase();
    `
    );
    await runProcess(ingressScript, projectRoot, archonHome, []);
    // Replaying after a policy edit retains the first resolved binding snapshot.
    await writeForgeEvents({ source: 'literal', value: 999 });
    await runProcess(ingressScript, projectRoot, archonHome, []);
    const listing = await inProcess(archonHome, host => triggerCommand(host, 'list', [], {}));
    expect(JSON.parse(listing.stdout)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceInstanceId: 'integration-github',
          deliveryId: expect.stringMatching(/^payload:[0-9a-f]{64}$/),
          outcome: 'matched',
        }),
      ])
    );
    expect(
      readRows<{ count: number }>(
        archonHome,
        "SELECT count(*) AS count FROM remote_agent_start_receipts WHERE source_instance_id='integration-github'"
      )[0]?.count
    ).toBe(1);
    await inProcess(archonHome, async host => {
      expect(await drain(host, 'integration-host')).toHaveLength(1);
    });
    const forgeRun = readRows<RunRow>(
      archonHome,
      'SELECT id,status,metadata,output_root FROM remote_agent_workflow_runs ORDER BY started_at'
    )[0];
    expect(forgeRun?.status).toBe('completed');
    if (!forgeRun?.output_root) throw new Error('Forge run has no output root');
    expect(
      readFileSync(
        join(getRunArtifactsDirForRoot(forgeRun.output_root, forgeRun.id), 'result.txt'),
        'utf8'
      ).trim()
    ).toBe('LIVE-9-live-config');
  }, 30_000);

  test('a bundled Standard Webhooks source authenticates, deduplicates and starts a governed run', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-standard-webhooks-integration-')));
    tempRoots.push(root);
    const archonHome = join(root, 'home');
    const projectRoot = join(root, 'project');
    const workflowsDir = join(projectRoot, '.archon', 'workflows');
    mkdirSync(workflowsDir, { recursive: true });
    writeFileSync(
      join(workflowsDir, 'order.yaml'),
      `name: order
description: Standard Webhooks integration proof.
mutates_checkout: false
inputs:
  count:
    required: true
nodes:
  - id: record
    bash: echo "$INPUTS_COUNT" > "$ARTIFACTS_DIR/result.txt"
`
    );
    // No `inputs:` declaration: a source must not pass event values to it.
    writeFileSync(
      join(workflowsDir, 'plain.yaml'),
      `name: plain
description: Declares no inputs.
mutates_checkout: false
nodes:
  - id: record
    bash: echo plain
`
    );
    expect(await Bun.spawn(['git', 'init', '-q'], { cwd: projectRoot }).exited).toBe(0);
    const identity = await inProcess(archonHome, host => triggerCommand(host, 'whoami', [], {}));
    const { runAsUserId } = JSON.parse(identity.stdout) as { runAsUserId: string };
    const packagesRoot = resolve(import.meta.dir, '../../..');
    const bindingWithoutRevision = {
      bindingId: 'order',
      hostId: 'integration-host',
      runAsUserId,
      resource: 'integration:orders',
      overlap: 'queue',
      launch: {
        cwd: projectRoot,
        workflowName: 'order',
        inputs: { count: 0 },
        isolation: { kind: 'in-place' },
      },
    };
    const standardInstall = join(root, 'installed-standard-webhooks-plugin');
    const standardBuild = await Bun.build({
      entrypoints: [join(packagesRoot, 'adapters/src/sources/standard-webhooks/source-plugin.ts')],
      outdir: standardInstall,
      target: 'bun',
      naming: 'source-plugin.mjs',
    });
    if (!standardBuild.success) throw new Error(standardBuild.logs.map(String).join('\n'));
    const standardEvents = join(root, 'standard-events');
    await writeEventFiles(
      [
        {
          sourceInstanceId: 'integration-orders',
          module: join(standardInstall, 'source-plugin.mjs'),
          config: { version: 1, signingSecretEnv: 'ARCHON_STANDARD_WEBHOOKS_TEST_SECRET' },
          bindings: [
            {
              binding: {
                ...bindingWithoutRevision,
                bindingId: 'order',
                inputMapping: { count: '/order/count' },
              },
            },
            {
              binding: {
                ...bindingWithoutRevision,
                bindingId: 'undeclared',
                inputMapping: { undeclared: '/order/count' },
              },
            },
            {
              binding: {
                ...bindingWithoutRevision,
                bindingId: 'undeclared-workflow',
                resource: 'integration:plain',
                launch: { ...bindingWithoutRevision.launch, workflowName: 'plain', inputs: {} },
                inputMapping: { count: '/order/count' },
              },
            },
          ],
        },
      ],
      standardEvents
    );
    const standardScript = join(root, 'receive-standard.ts');
    writeFileSync(
      standardScript,
      `
      import { createHmac } from 'node:crypto';
      import { OpenAPIHono } from ${JSON.stringify(import.meta.resolve('@hono/zod-openapi'))};
      import { loadTestSourceHost } from ${JSON.stringify(join(packagesRoot, 'core/src/workflows/event-files.test-fixture.ts'))};
      import { registerWebhookSourceRoutes } from ${JSON.stringify(join(packagesRoot, 'server/src/routes/webhooks.ts'))};
      import { closeDatabase } from ${JSON.stringify(join(packagesRoot, 'core/src/db/connection.ts'))};
      import { createSqlWorkflowHost } from ${JSON.stringify(join(packagesRoot, 'core/src/workflows/sql-host.ts'))};
      import { sourceBells } from ${JSON.stringify(join(packagesRoot, 'core/src/db/source-bells.ts'))};
      import { hasStartReceiptForDelivery } from ${JSON.stringify(join(packagesRoot, 'core/src/db/resource-starts.ts'))};
      const workflowHost = createSqlWorkflowHost();
      process.env.ARCHON_STANDARD_WEBHOOKS_TEST_SECRET = 'whsec_' + Buffer.from('test-secret').toString('base64');
      let runAsUserRemoved = false;
      const host = await loadTestSourceHost(${JSON.stringify(standardEvents)}, {
        acceptReceipt: workflowHost.deps.store.acceptStartReceipt,
        isKnownUser: async id => !runAsUserRemoved && (await workflowHost.records.users.getUserById(id)) !== null,
        hasDeliveryReceipt: hasStartReceiptForDelivery,
        getReceipt: workflowHost.deps.store.getStartReceipt,
        bells: sourceBells,
      });
      const app = new OpenAPIHono();
      registerWebhookSourceRoutes(app, host);
      const payload = JSON.stringify({order:{count:12},workflowName:'evil',cwd:'/evil',runAsUserId:'evil',hostId:'evil',resource:'evil',isolation:{kind:'worktree'}});
      const id = 'order-one';
      const timestamp = String(Math.floor(Date.now()/1000));
      const headers = (body, ts = timestamp, deliveryId = id) => ({
        'webhook-id': deliveryId, 'webhook-timestamp': ts,
        'webhook-signature': 'v1,'+createHmac('sha256','test-secret').update(deliveryId+'.'+ts+'.'+body).digest('base64'),
      });
      const post = async (body, hdrs, expected) => {
        // Bytes, as on the wire: Bun keeps a string body's BOM in text() where HTTP bytes lose it.
        const response = await app.request('/webhooks/sources/integration-orders', {method:'POST',body:new TextEncoder().encode(body),headers:hdrs});
        if(response.status !== expected) throw Error('Expected '+expected+', got '+response.status+' for '+hdrs['webhook-id']+' '+JSON.stringify(body.slice(0,12)));
      };
      await post(payload, {}, 401);
      await post(payload+' ', headers(payload), 401);
      await post(payload, headers(payload, String(Number(timestamp)-301)), 401);
      // A UTF-8 BOM is part of the received bytes: prefixing one changes the signed content.
      await post('\\uFEFF'+payload, headers(payload), 401);
      if ((await workflowHost.deps.store.listStartReceipts()).some(r => r.sourceInstanceId === 'integration-orders')) throw Error('Unauthenticated receipt persisted');
      await post(payload, headers(payload), 200);
      // A replay keeps its first acceptance even when today's run-as check would fail.
      runAsUserRemoved = true;
      await post(payload, headers(payload), 200);
      runAsUserRemoved = false;
      // Signed with its BOM, the delivery authenticates; JSON forbids a BOM, so it is malformed.
      const bomBody = '\\uFEFF'+JSON.stringify({order:{count:1}});
      await post(bomBody, headers(bomBody, timestamp, 'bom-one'), 400);
      const changed = JSON.stringify({order:{count:13}});
      await post(changed, headers(changed), 409);
      await closeDatabase();
    `
    );
    await runProcess(standardScript, projectRoot, archonHome, []);
    expect(
      readRows<{ delivery_id: string; outcome: string }>(
        archonHome,
        "SELECT delivery_id, outcome FROM remote_agent_start_receipts WHERE source_instance_id='integration-orders' ORDER BY delivery_id"
      )
    ).toEqual([
      { delivery_id: 'bom-one', outcome: 'malformed' },
      { delivery_id: 'order-one', outcome: 'matched' },
    ]);
    // The drain admits the declared binding and fails for the two it refuses.
    await inProcess(archonHome, async host => {
      const admitted: string[] = [];
      const status = await triggerCommand(
        host,
        'drain',
        [],
        { host: 'integration-host' },
        {
          dispatch: async requestId => {
            admitted.push(requestId);
            return null;
          },
        }
      );
      expect(status).toBe(1);
      expect(admitted).toHaveLength(1);
      for (const requestId of admitted)
        expect((await execute(host, 'integration-host', requestId)).success).toBe(true);
    });
    expect(
      readRows(
        archonHome,
        'SELECT binding_id,preparation_status FROM remote_agent_start_receipt_bindings ORDER BY binding_id'
      )
    ).toEqual([
      { binding_id: 'order', preparation_status: 'complete' },
      { binding_id: 'undeclared', preparation_status: 'rejected' },
      { binding_id: 'undeclared-workflow', preparation_status: 'rejected' },
    ]);

    const standardRun = readRows<RunRow>(
      archonHome,
      'SELECT id,status,metadata,output_root FROM remote_agent_workflow_runs ORDER BY started_at'
    )[0];
    expect(standardRun?.status).toBe('completed');
    expect(JSON.parse(standardRun?.metadata ?? '{}')).toMatchObject({
      inputs_values: { count: 12 },
    });
    if (!standardRun?.output_root) throw new Error('Standard Webhooks run has no output root');
    expect(
      readFileSync(
        join(getRunArtifactsDirForRoot(standardRun.output_root, standardRun.id), 'result.txt'),
        'utf8'
      ).trim()
    ).toBe('12');
    expect(
      readRows<RequestRow>(
        archonHome,
        'SELECT id,status,launch FROM remote_agent_resource_start_requests'
      )
    ).toHaveLength(1);
  }, 30_000);

  // Windows has no POSIX signal delivery, and Git Bash's $PPID is an MSYS PID, not a Windows one.
  test.skipIf(process.platform === 'win32')(
    'a graceful signal settles the owned run so its resource slot admits the next start',
    async () => {
      const fixture = await heldTriggerRun('signal');
      // A bash node's parent is the `trigger execute` process that owns the run.
      fixture.writeWorkflow(stagedPidWriter(fixture.pidFile));
      let sleepPid: number | undefined;
      try {
        const first = await fixture.fireDetached();
        const [ownerPid, nodePid] = await publishPidsAfterConsumerWaits(
          fixture.pidFile,
          waitFor(() => {
            if (fixture.runs()[0]?.status !== 'running') return undefined;
            return readRecordedPids(fixture.pidFile);
          }, 'trigger execution to start its node')
        );
        sleepPid = nodePid;

        process.kill(ownerPid, 'SIGTERM');
        const failed = await waitFor(() => {
          const run = fixture.runs()[0];
          return run?.status === 'failed' ? run : undefined;
        }, 'signalled run to settle as failed');
        expect(JSON.parse(failed.metadata)).toMatchObject({
          error: 'Process terminated (SIGTERM)',
        });
        await waitFor(
          () => (processHasExited(ownerPid) ? true : undefined),
          'signalled owner to exit'
        );
        activeRuns.delete(first);

        // With the run terminal, the capacity-1 slot admits the next start at once.
        fixture.writeWorkflow('echo done');
        await inProcess(fixture.archonHome, async host => {
          const [next] = await fixture.fire(host);
          expect((await execute(host, fixture.hostId, String(next))).success).toBe(true);
        });
        expect(fixture.requests().map(row => row.status)).toEqual(['admitted', 'admitted']);
      } finally {
        if (sleepPid !== undefined) killAll([sleepPid]);
      }
    },
    30_000
  );

  test('workflow cancel stops a run executing in a detached trigger execute process', async () => {
    const fixture = await heldTriggerRun('cancel-proof');
    // A bash node's parent is the `trigger execute` process that owns the run.
    fixture.writeWorkflow(stagedPidWriter(fixture.pidFile));
    let pids: number[] = [];
    try {
      const first = await fixture.fireDetached();
      pids = await publishPidsAfterConsumerWaits(fixture.pidFile, recordedPids(fixture.pidFile));

      // The next start captures its own source at intake and waits behind the slot.
      fixture.writeWorkflow('echo done');
      const cancelled = await inProcess(fixture.archonHome, async host => {
        expect(await fixture.fire(host)).toEqual([]);
        expect(fixture.requests()[1]?.status).toBe('queued');
        return await operatorOperationCommand(
          host,
          'runCancel',
          { run: first },
          false,
          process.env
        );
      });
      expect(cancelled.value, cancelled.stdout + cancelled.stderr).toBe(0);
      activeRuns.delete(first);
      expect(fixture.runs()[0]?.status).toBe('cancelled');
      // Git Bash reports MSYS PIDs on Windows, so the PID check is POSIX-only; there the
      // cancel command's own confirmation that the owner's tree stopped is the proof.
      if (process.platform !== 'win32') {
        for (const pid of pids) expect(processHasExited(pid)).toBe(true);
      }

      // The cancelled run released the capacity-1 slot, so a drain admits the queue.
      await inProcess(fixture.archonHome, async host => {
        expect(await drain(host, fixture.hostId)).toHaveLength(1);
      });
      expect(fixture.runs()[1]?.status).toBe('completed');
      expect(fixture.requests().map(row => row.status)).toEqual(['admitted', 'admitted']);
    } finally {
      killAll(pids);
    }
  }, 30_000);

  function recordedPids(pidFile: string): Promise<[owner: number, node: number]> {
    return waitFor(() => readRecordedPids(pidFile), 'trigger node to record its PIDs');
  }

  function killAll(pids: number[]): void {
    if (process.platform === 'win32') return;
    for (const pid of pids.filter(pid => pid > 0)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  }

  /**
   * Watches the first run while `act` runs: `cancelled` is what releases the slot, so it
   * must never be visible while the owner or its node is still alive. PIDs are MSYS values
   * under Git Bash, so the watch is POSIX-only.
   */
  async function releasedWhileOwnerAlive(
    runs: () => RunRow[],
    pids: number[],
    act: () => Promise<void>
  ): Promise<boolean> {
    let watching = true;
    let released = false;
    const watch = (async (): Promise<void> => {
      while (watching) {
        if (
          process.platform !== 'win32' &&
          runs()[0]?.status === 'cancelled' &&
          !pids.every(processHasExited)
        ) {
          released = true;
        }
        await Bun.sleep(10);
      }
    })();
    try {
      await act();
    } finally {
      watching = false;
      await watch;
    }
    return released;
  }

  test('workflow abandon stops a live detached owner before the queued start is admitted', async () => {
    // The held node ignores SIGTERM, so its process group outlives the terminator's
    // first signal until the SIGKILL escalation. That keeps a wrong order (cancelled
    // before the tree is gone) visible for seconds instead of milliseconds.
    const fixture = await heldTriggerRun('abandon', "trap '' TERM; ");
    let pids: number[] = [];
    try {
      const first = await fixture.fireDetached();
      pids = await recordedPids(fixture.pidFile);
      const [ownerPid] = pids;

      // The next start waits behind the slot. A drain while the owner is alive must
      // leave it queued: the slot is still held.
      fixture.writeWorkflow('echo done');
      let abandon = { value: 1, stdout: '', stderr: '' };
      const released = await releasedWhileOwnerAlive(fixture.runs, pids, async () => {
        abandon = await inProcess(fixture.archonHome, async host => {
          expect(await fixture.fire(host)).toEqual([]);
          expect(await drain(host, fixture.hostId)).toEqual([]);
          expect(fixture.requests()[1]?.status).toBe('queued');
          return await operatorOperationCommand(
            host,
            'runAbandon',
            { run: first },
            false,
            process.env
          );
        });
      });
      expect(abandon.value, abandon.stdout + abandon.stderr).toBe(0);
      activeRuns.delete(first);

      expect(released).toBe(false);
      expect(fixture.runs()[0]?.status).toBe('cancelled');
      expect(abandon.stdout).toContain("Stopped the run's live owner process");
      if (process.platform !== 'win32') {
        expect(abandon.stdout).toContain(`(pid ${String(ownerPid)})`);
        for (const pid of pids) expect(processHasExited(pid)).toBe(true);
      }

      // With the owner gone and the run cancelled, the queued start is admitted.
      await inProcess(fixture.archonHome, async host => {
        expect(await drain(host, fixture.hostId)).toHaveLength(1);
      });
      expect(fixture.runs()[1]?.status).toBe('completed');
      expect(fixture.requests().map(row => row.status)).toEqual(['admitted', 'admitted']);
    } finally {
      killAll(pids);
    }
  }, 30_000);

  /**
   * Cancel through the shared op from outside the run's owner, the way the server's API
   * route and Slack do.
   */
  async function serverSideCancel(
    archonHome: string,
    runId: string
  ): Promise<{ ok: boolean; kind?: string; pid?: number; reason?: string; message?: string }> {
    const { value } = await inProcess(archonHome, async () => {
      try {
        const result = await createSqlWorkflowOperations().cancelWorkflow(runId, {
          kind: 'operator',
        });
        return {
          ok: true,
          kind: result.kind,
          pid: result.kind === 'stopped' ? result.pid : undefined,
        };
      } catch (error) {
        if (!(error instanceof CancelRefusedError)) throw error;
        return { ok: false, reason: error.reason, message: error.message };
      }
    });
    return value;
  }

  test('server-side cancel stops a live detached owner before the queued start is admitted', async () => {
    // Same shape as the abandon spec above: the held node ignores SIGTERM, so a wrong
    // order (cancelled before the tree is gone) stays visible until the SIGKILL.
    const fixture = await heldTriggerRun('cancel', "trap '' TERM; ");
    let pids: number[] = [];
    try {
      const first = await fixture.fireDetached();
      pids = await recordedPids(fixture.pidFile);
      const [ownerPid] = pids;

      fixture.writeWorkflow('echo done');
      await inProcess(fixture.archonHome, async host => {
        expect(await fixture.fire(host)).toEqual([]);
      });
      expect(fixture.requests()[1]?.status).toBe('queued');

      let cancel: Awaited<ReturnType<typeof serverSideCancel>> = { ok: false };
      const released = await releasedWhileOwnerAlive(fixture.runs, pids, async () => {
        cancel = await serverSideCancel(fixture.archonHome, first);
      });
      if (!cancel.ok) throw new Error(`cancel refused: ${String(cancel.message)}`);
      activeRuns.delete(first);

      expect(cancel.kind).toBe('stopped');
      expect(released).toBe(false);
      expect(fixture.runs()[0]?.status).toBe('cancelled');
      if (process.platform !== 'win32') {
        expect(cancel.pid).toBe(ownerPid);
        for (const pid of pids) expect(processHasExited(pid)).toBe(true);
      }

      await inProcess(fixture.archonHome, async host => {
        expect(await drain(host, fixture.hostId)).toHaveLength(1);
      });
      expect(fixture.runs()[1]?.status).toBe('completed');
    } finally {
      killAll(pids);
    }
  }, 30_000);

  test.skipIf(process.platform === 'win32')(
    'server-side cancel of an owner that is gone refuses and leaves the run holding its slot',
    async () => {
      const fixture = await heldTriggerRun('cancel-orphan');
      let pids: number[] = [];
      try {
        const first = await fixture.fireDetached();
        pids = await recordedPids(fixture.pidFile);
        const [ownerPid] = pids;
        process.kill(ownerPid, 'SIGKILL');
        // Wait by the rule cancel and abandon apply, not for `ps` to show a zombie: on Linux a
        // killed owner can read as a zombie before its socket closes, and a probe then gets
        // ECONNRESET, which proves nothing. Only a reaped owner fails signal 0 with ESRCH.
        await waitFor(() => (isPidProvablyGone(ownerPid) ? true : undefined), 'owner to be reaped');
        activeRuns.delete(first);

        const cancel = await serverSideCancel(fixture.archonHome, first);

        expect(cancel).toMatchObject({ ok: false, reason: 'no_owner_answered' });
        expect(cancel.message).toContain(
          `Recorded owner: host ${hostname()}, pid ${String(ownerPid)}.`
        );
        expect(fixture.runs()[0]?.status).toBe('running');
      } finally {
        killAll(pids);
      }
    },
    30_000
  );

  // An owner killed outright leaves a socket nobody listens on, which is the unreachable
  // case. SIGKILL and real PIDs are POSIX-only.
  test.skipIf(process.platform === 'win32')(
    'workflow abandon of an owner that is gone prints what the run recorded, then cancels',
    async () => {
      const fixture = await heldTriggerRun('orphan');
      let pids: number[] = [];
      try {
        const first = await fixture.fireDetached();
        pids = await recordedPids(fixture.pidFile);
        const [ownerPid] = pids;

        process.kill(ownerPid, 'SIGKILL');
        await waitFor(() => (isPidProvablyGone(ownerPid) ? true : undefined), 'owner to be reaped');
        activeRuns.delete(first);
        // Nothing settled the row: SIGKILL gives the owner no chance to.
        expect(fixture.runs()[0]?.status).toBe('running');

        const abandon = await inProcess(fixture.archonHome, host =>
          operatorOperationCommand(host, 'runAbandon', { run: first }, false, process.env)
        );

        expect(abandon.value).toBe(0);
        expect(abandon.stdout).toContain(
          `No live owner answered for this run on this host (${hostname()}; `
        );
        expect(abandon.stdout).toContain(
          `Recorded owner: host ${hostname()}, pid ${String(ownerPid)}.`
        );
        expect(abandon.stdout).toMatch(/Last activity: \d{4}-\d{2}-\d{2}T/);
        expect(abandon.stdout).not.toContain('another host');
        expect(fixture.runs()[0]?.status).toBe('cancelled');
      } finally {
        killAll(pids);
      }
    },
    30_000
  );
});

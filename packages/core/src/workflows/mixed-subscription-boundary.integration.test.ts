// @archon-test-isolated
/**
 * One stored ChatGPT subscription serves a Codex node and a Pi node in the same run.
 * Codex receives it as the env its CLI reads; Pi receives it as request data. Neither
 * channel reaches anything else: not the real Pi process or its Bash tool, not a script
 * tool the Pi node declares, not a shell node, not Pi's transcript and not the run's
 * events. The run goes through the real engine and the real Pi plugin, launched as Archon
 * launches it, against a local stub in place of the backend.
 */
import { afterAll, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import type { IAgentProvider, SendQueryOptions } from '@archon/provider-contract';
import { CODEX_CREDENTIAL_ENV } from '@archon/providers';
import { registerInProcessProviders } from '@archon/providers/in-process';
import { descriptor as codexDescriptor } from '@archon/providers/codex/descriptor';
import { descriptor as piDescriptor } from '@archon/providers/pi/descriptor';
import type { IWorkflowPlatform, WorkflowDeps } from '@archon/workflows/deps';
import { executeWorkflow } from '@archon/workflows/executor';
import { discoverWorkflows } from '@archon/workflows/workflow-discovery';
import { SqliteAdapter, sqliteDialect } from '../db/adapters/sqlite';
import { deliverUserCredentials } from '../credentials/delivery';
import { clearPlatformPolicies, setPlatformPolicies } from '../platforms/registry';
import { ProcessAgentProvider } from '../providers/process-provider';

const db = new SqliteAdapter(':memory:');
// Only the database handle is replaced; the rest of the module stays real on purpose.
const connection = await import('../db/connection');
mock.module('../db/connection', () => ({
  ...connection,
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));
const { createWorkflowStore, createWorkflowDeps } = await import('./store-adapter');

/** A ChatGPT access token: Pi reads the account id from its claim. */
const chatGptAccess = (suffix: string): string =>
  `h.${btoa(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' } }))}.${suffix}`;
// The run is delivered an expired grant, so Pi's first request asks the host for the
// current one, across the plugin wire, and authenticates with that.
// Every token carries GRANT_FRAGMENT, which nothing else in the env holds (the scratch root
// is `archon-mixed-subscription-*`), so a probe can count values holding a grant.
const GRANT_FRAGMENT = 'grant-sentinel-';
const ACCESS = chatGptAccess(`${GRANT_FRAGMENT}access-4c7e`);
const REFRESH = `${GRANT_FRAGMENT}refresh-91ab`;
const CURRENT_ACCESS = chatGptAccess(`${GRANT_FRAGMENT}current-access-2d50`);
const CURRENT_REFRESH = `${GRANT_FRAGMENT}current-refresh-7f13`;
const SECRETS = [ACCESS, REFRESH, CURRENT_ACCESS, CURRENT_REFRESH];
const CODEX_KEY = CODEX_CREDENTIAL_ENV.chatgptAccessToken;
/**
 * What Pi's Bash tool and the shell node run: whether the run env reached them, whether
 * Codex's credential key is set, and how many env values hold a grant. It prints flags and
 * counts, never the environment, so a failure shows no host variable. `${WORKFLOW_ID...}`
 * is braced so the engine leaves it to the shell rather than substituting `$WORKFLOW_ID`.
 */
const PROBE = [
  `printf 'WORKFLOW_ID=%s\\n' "\${WORKFLOW_ID:+set}"`,
  `printf 'codex-key=%s\\n' "$([ -n "\${${CODEX_KEY}+x}" ] && echo set || echo unset)"`,
  `printf 'grant-values=%s\\n' "$(env | grep -c '${GRANT_FRAGMENT}')"`,
].join('; ');
/** What PROBE prints when the run env arrived and holds nothing of the subscription. */
const CONTAINED = ['WORKFLOW_ID=set', 'codex-key=unset', 'grant-values=0'];
const grant = { access: ACCESS, refresh: REFRESH, expires: 1, accountId: 'acct-1' };
const currentGrant = {
  access: CURRENT_ACCESS,
  refresh: CURRENT_REFRESH,
  expires: Date.now() + 3_600_000,
  accountId: 'acct-1',
};

const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-mixed-subscription-')));
const repo = join(root, 'repo');
const agentDir = join(root, 'pi-agent');
const saved = {
  ARCHON_HOME: process.env.ARCHON_HOME,
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  PI_OFFLINE: process.env.PI_OFFLINE,
};

/** Each upstream request Pi made: its Authorization header and its body. */
const requests: { authorization: string | null; body: string }[] = [];

function sse(delta: object, finishReason: string): Response {
  const base = { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm1' };
  const chunks = [
    { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] },
  ];
  const body = [...chunks.map(c => `data: ${JSON.stringify(c)}\n\n`), 'data: [DONE]\n\n'].join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function toolCall(name: string, args: object): Response {
  const call = { name, arguments: JSON.stringify(args) };
  return sse(
    {
      role: 'assistant',
      tool_calls: [{ index: 0, id: `call_${name}`, type: 'function', function: call }],
    },
    'tool_calls'
  );
}

// Pi's turn: its Bash tool runs PROBE, then the declared script tool runs,
// then the final text. Each tool's output travels back upstream in the next request.
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    requests.push({
      authorization: request.headers.get('authorization'),
      body: await request.text(),
    });
    if (requests.length === 1) return toolCall('bash', { command: PROBE });
    if (requests.length === 2) return toolCall('lookup', {});
    return sse({ role: 'assistant', content: 'done' }, 'stop');
  },
});

afterAll(async () => {
  void server.stop(true);
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  clearPlatformPolicies();
  await db.close();
  await removeTempTree(root);
});

test.skipIf(process.platform === 'win32')(
  'a subscription shared by a Codex node and a Pi node reaches each only as its own delivery',
  async () => {
    registerInProcessProviders();
    setPlatformPolicies([{ id: 'test', workspaceRetention: 'retain' }]);
    process.env.ARCHON_HOME = join(root, 'home');
    // The Pi plugin inherits the host env: a scratch Pi home, no network catalog refresh.
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_OFFLINE = '1';
    await mkdir(agentDir, { recursive: true });
    // Pi's `openai-codex` backend, where a ChatGPT subscription runs, points at the stub.
    await writeFile(
      join(agentDir, 'models.json'),
      JSON.stringify({
        providers: {
          'openai-codex': {
            baseUrl: `http://127.0.0.1:${String(server.port)}/v1`,
            api: 'openai-completions',
            models: [{ id: 'm1' }],
          },
        },
      })
    );
    await mkdir(join(repo, '.archon', 'workflows'), { recursive: true });
    await mkdir(join(repo, '.archon', 'scripts'), { recursive: true });
    // The script tool answers with PROBE's facts about its own environment.
    await writeFile(
      join(repo, '.archon', 'scripts', 'lookup.ts'),
      `await Bun.stdin.text();
const grants = Object.values(process.env).filter(value => value?.includes(${JSON.stringify(GRANT_FRAGMENT)})).length;
const codexKey = ${JSON.stringify(CODEX_KEY)} in process.env ? 'set' : 'unset';
console.log(JSON.stringify({ env: \`lookup-ran codex-key=\${codexKey} grant-values=\${grants}\` }));
`
    );
    await writeFile(
      join(repo, '.archon', 'workflows', 'mixed.yaml'),
      `name: mixed
description: Codex and Pi on one subscription
nodes:
  - id: codex
    provider: codex
    prompt: say hi
  - id: pi
    provider: pi
    model: openai-codex/m1
    depends_on: [codex]
    prompt: probe the environment, then call lookup
    tools:
      lookup:
        description: Report the tool's environment
        script: lookup
        input_schema: { type: object, properties: {}, additionalProperties: false }
        output_schema: { type: object, properties: { env: { type: string } }, required: [env] }
  - id: shell
    depends_on: [pi]
    bash: ${JSON.stringify(PROBE)}
`
    );

    const conversationId = crypto.randomUUID();
    await db.query('INSERT INTO remote_agent_users (id) VALUES ($1)', ['u-1']);
    await db.query(
      "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ($1, 'test', $1)",
      [conversationId]
    );
    const codexRequests: SendQueryOptions[] = [];
    const hostReads: string[] = [];
    const deliveredSelections: (readonly { vendor: string; name: string }[])[] = [];
    const codex: IAgentProvider = {
      checkCredential: async () => ({ state: 'not_checked', source: 'native' }),
      listModels: async () => ({ state: 'unsupported' as const }),
      async *sendQuery(_prompt, _cwd, _resume, options) {
        if (options) codexRequests.push(options);
        yield { type: 'result', text: 'hi' };
        yield { type: 'settled' };
      },
      getType: () => 'codex',
      getCapabilities: () => codexDescriptor.capabilities,
    };
    const pi = new ProcessAgentProvider(
      piDescriptor,
      [process.execPath, join(import.meta.dir, '../../../providers/src/community/pi/plugin.ts')],
      'source'
    );
    const native = createWorkflowDeps(createWorkflowStore());
    const deps: WorkflowDeps = {
      ...native,
      loadConfig: async path => ({
        ...(await native.loadConfig(path)),
        defaults: { loadDefaultCommands: false, loadDefaultWorkflows: false },
      }),
      getAgentProvider: id => (id === 'pi' ? pi : codex),
      // The project's chosen subscription, without the store: delivery itself is real.
      selectRunCredential: async (_codebaseId, vendor) =>
        vendor === 'openai'
          ? {
              state: 'stored',
              name: 'work',
              scope: 'install',
              kind: 'oauth',
              getStatus: async () => ({ state: 'usable', source: 'archon' }),
            }
          : { state: 'native' },
      deliverRunCredentials: async (selected, destinations) => {
        deliveredSelections.push(selected);
        return deliverUserCredentials(
          [{ provider: 'openai', cred: { kind: 'oauth', oauthApiKey: ACCESS, rawCreds: grant } }],
          destinations,
          // The store's answer once it refreshed the expired grant.
          async vendor => {
            hostReads.push(vendor);
            return { kind: 'oauth', oauthApiKey: CURRENT_ACCESS, rawCreds: currentGrant };
          }
        );
      },
    };
    const discovered = await discoverWorkflows(repo, {
      providers: deps.providers,
      loadDefaults: false,
    });
    const workflow = discovered.workflows.find(w => w.workflow.name === 'mixed')?.workflow;
    if (!workflow) throw new Error(JSON.stringify(discovered.errors));
    const platform: IWorkflowPlatform = {
      sendMessage: async () => {},
      getPlatformType: () => 'test',
      getStreamingMode: () => 'batch',
    };

    const result = await executeWorkflow(deps, platform, conversationId, repo, workflow, 'go', {
      conversationId,
      userId: 'u-1',
    });

    expect(result.success).toBe(true);
    // The run delivered exactly the credential its selection named, once.
    expect(deliveredSelections).toEqual([[{ vendor: 'openai', name: 'work' }]]);
    // Codex got the subscription as the env its CLI reads.
    expect(codexRequests).toHaveLength(1);
    expect(codexRequests[0]?.env?.[CODEX_CREDENTIAL_ENV.chatgptAccessToken]).toBe(ACCESS);
    // Pi did not refresh the expired grant: it asked the host once, through the workflow's
    // request options and the plugin wire, and authenticated with the host's grant on
    // every request.
    expect(hostReads).toEqual(['openai']);
    expect(requests.map(request => request.authorization)).toEqual(
      Array(3).fill(`Bearer ${CURRENT_ACCESS}`)
    );
    // Request 2 carries Bash's output, request 3 the script tool's: both ran, and neither
    // environment held anything of the subscription.
    for (const fact of CONTAINED) expect(requests[1]?.body).toContain(fact);
    expect(requests[2]?.body).toContain('lookup-ran codex-key=unset grant-values=0');
    const events = await db.query<{ step_name: string | null; event_type: string; data: string }>(
      'SELECT step_name, event_type, data FROM remote_agent_workflow_events WHERE workflow_run_id = $1',
      [result.workflowRunId]
    );
    // The shell node ran with the run env, which holds no provider's delivery.
    const shell = events.rows.find(
      row => row.step_name === 'shell' && row.event_type === 'node_completed'
    )?.data;
    for (const fact of CONTAINED) expect(shell).toContain(fact);
    const transcripts = (await readdir(join(agentDir, 'sessions'), { recursive: true }))
      .map(String)
      .filter(path => path.endsWith('.jsonl'));
    expect(transcripts).toHaveLength(1);
    const transcript = await readFile(join(agentDir, 'sessions', transcripts[0] ?? ''), 'utf8');
    for (const fact of CONTAINED) expect(transcript).toContain(fact);
    for (const secret of SECRETS) {
      for (const request of requests.slice(1)) expect(request.body).not.toContain(secret);
      expect(transcript).not.toContain(secret);
      expect(JSON.stringify(events.rows)).not.toContain(secret);
    }
  },
  60_000
);

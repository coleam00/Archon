// @archon-test-isolated
/**
 * The operator operations over MCP at `/mcp`, through the server's gate: the attention
 * operations through their `attention_*` tools, `operatorWhoami` through `whoami`, and the rest
 * of the table through `operate_read` or `operate_write`, read back from the tool result as a
 * client reads it. The own fixtures are what only this transport carries: who may call, the
 * tool list, the instructions, the legacy fallback, the skill, and an operator's walk through
 * one ask.
 */
import { expect, spyOn, test } from 'bun:test';
import { z } from 'zod';
import { askIdOfRef, askItemRef } from '@archon/workflows/attention-item-refs';
import {
  finishNodeExecution,
  newNodeInvocation,
  startNodeExecution,
} from '@archon/workflows/node-execution';
import { serializeNodeStateRecord } from '@archon/workflows/node-record-serialization';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import {
  runOperatorConformance,
  type ConformanceHost,
} from '@archon/core/operations/operation.conformance';
import { modelMayCall } from '@archon/core/operations/model-surfaces';
import { operationNames } from '@archon/core/operations/operation';
import { modelOperationNames } from '@archon/core/orchestrator/operation-tools';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import {
  attentionQueueItemVariants,
  type AttentionQueueItem,
} from '@archon/workflows/attention-queue';
import { kindTakesAnswer } from '@archon/core/operations/attention-items';
import { offSurfaceCliText } from '@archon/core/orchestrator/operation-tools.test-fixture';
import { ATTENTION_SKILL_NAME, attentionSkillTree } from '@archon/core/operations/attention-skill';
import {
  callOperate,
  MCP_OPERATION_TOOLS,
  MCP_WAIT_SECONDS,
  OPERATE_TOOLS,
} from '../mcp/mcp-tools';
import { mcpAnswer, mcpRequest, mcpSurface, operatorApp } from '../test-support/operation-surface';
import { asProxyUser } from '../test-support/proxy-identity';

/** The parts of a reference's result schema the skill test looks into. */
interface ResultSchema {
  const?: unknown;
  properties?: Record<string, ResultSchema>;
  oneOf?: ResultSchema[];
}

/** Who may call `/mcp`: only a live named token. */
function mcpCallers(host: ConformanceHost): void {
  const list = (headers: Record<string, string>) =>
    mcpRequest(operatorApp(host.deps), 'tools/list', {}, headers);

  test('a call without a token is refused 401 with a Bearer challenge', async () => {
    const response = await list({});
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
  });

  test('a revoked token is refused 401 with an invalid_token challenge', async () => {
    const { createOperatorToken, revokeOperatorToken } = await import(
      '@archon/core/db/operator-tokens'
    );
    const { id, token } = await createOperatorToken('revoked-mcp');
    await revokeOperatorToken(id);
    const response = await list({ authorization: `Bearer ${token}` });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
  });

  test('a signed-in user without a token is refused 401 with a Bearer challenge', async () => {
    const response = await asProxyUser('signed-in-user', list);
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
  });
}

/** What a client sees of the server: the nine tools, the instructions, the legacy fallback, the skill. */
function mcpCatalog(host: ConformanceHost): void {
  async function bearer(): Promise<Record<string, string>> {
    const { createOperatorToken } = await import('@archon/core/db/operator-tokens');
    return { authorization: `Bearer ${(await createOperatorToken('catalog')).token}` };
  }

  /** A legacy (pre-2026-07-28) JSON-RPC request: no per-request envelope. */
  async function legacy(app: ReturnType<typeof operatorApp>, body: Record<string, unknown>) {
    return mcpAnswer(
      await app.request('/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(await bearer()),
        },
        body: JSON.stringify({ jsonrpc: '2.0', ...body }),
      })
    );
  }

  const initialize = {
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'legacy', version: '1' },
    },
  };

  test('tools/list lists the nine tools, each read tool over operations that change nothing', async () => {
    const answer = await mcpAnswer(
      await mcpRequest(operatorApp(host.deps), 'tools/list', {}, await bearer())
    );
    const tools = (answer.result as { tools: Record<string, unknown>[] }).tools;
    const hints = Object.fromEntries(tools.map(tool => [tool.name, tool.annotations]));
    // In the order an operator calls them.
    expect(Object.entries(hints)).toEqual([
      ['attention_list', { readOnlyHint: true, destructiveHint: false }],
      ['attention_wait', { readOnlyHint: true, destructiveHint: false }],
      ['attention_get', { readOnlyHint: true, destructiveHint: false }],
      ['attention_claim', { readOnlyHint: false, destructiveHint: false }],
      ['attention_answer', { readOnlyHint: false, destructiveHint: true }],
      ['attention_release', { readOnlyHint: false, destructiveHint: false }],
      ['whoami', { readOnlyHint: true, destructiveHint: false }],
      ['operate_read', { readOnlyHint: true, destructiveHint: false }],
      ['operate_write', { readOnlyHint: false, destructiveHint: true }],
    ]);
    // ChatGPT tells connected accounts apart by the tool marked as the profile.
    expect(tools.find(tool => tool.name === 'whoami')?._meta).toEqual({ 'openai/profile': true });
    const wait = tools.find(tool => tool.name === 'attention_wait');
    expect(wait?.inputSchema).toMatchObject({
      properties: { after: expect.any(Object), timeout: { maximum: 30, default: 30 } },
      required: ['after'],
    });
    // A model on MCP may have no shell: no description or input schema carries CLI text.
    expect(tools.filter(tool => offSurfaceCliText(JSON.stringify(tool))).map(t => t.name)).toEqual(
      []
    );

    // Every operation a model may call without a tool of its own is in exactly one operate
    // tool's name enum, the one its readOnly picks, and that tool's description lists it; no
    // other operation is in either, so an operation with its own tool has its tool's bound only.
    const operate = (name: string) => {
      const tool = tools.find(candidate => candidate.name === name);
      const schema = tool?.inputSchema as { properties: { name: { enum: string[] } } };
      return { names: schema.properties.name.enum, description: String(tool?.description) };
    };
    const read = operate('operate_read');
    const write = operate('operate_write');
    const ownTool = new Set<string>(Object.values(MCP_OPERATION_TOOLS).map(t => t.operation));
    const operated = modelOperationNames(operatorOperations).filter(name => !ownTool.has(name));
    expect([...read.names, ...write.names].sort()).toEqual([...operated].sort());
    for (const name of operated)
      expect({ name, read: read.names.includes(name), write: write.names.includes(name) }).toEqual({
        name,
        read: operatorOperations[name].readOnly,
        write: !operatorOperations[name].readOnly,
      });
    for (const name of operationNames(operatorOperations))
      expect({
        name,
        read: read.description.includes(`- ${name}: `),
        write: write.description.includes(`- ${name}: `),
      }).toEqual({ name, read: read.names.includes(name), write: write.names.includes(name) });
  });

  test('neither operate tool runs an operation a model may not call: its name is not one they accept', async () => {
    for (const tool of ['operate_read', 'operate_write']) {
      const answer = await mcpAnswer(
        await mcpRequest(
          operatorApp(host.deps),
          'tools/call',
          { name: tool, arguments: { name: 'operatorTokenCreate', input: { name: 'leak' } } },
          await bearer()
        )
      );
      expect(answer.result).toMatchObject({
        isError: true,
        structuredContent: {
          ok: false,
          refusal: { code: 'input_invalid', message: expect.stringMatching(/^name: /) },
        },
      });
    }
    const listed = await host.deps.operatorTokens.listOperatorTokens();
    expect(listed.map(({ name }) => name)).not.toContain('leak');
  });

  test('an operation called on a tool that does not run it is refused naming the tool that does, and nothing runs', async () => {
    const before = await host.deps.projects.codebases.getCodebase(host.codebaseId);
    const call = async (tool: string, name: string, input: Record<string, unknown>) =>
      (
        (
          await mcpAnswer(
            await mcpRequest(
              operatorApp(host.deps),
              'tools/call',
              { name: tool, arguments: { name, input } },
              await bearer()
            )
          )
        ).result as { structuredContent: unknown }
      ).structuredContent;
    // A read tool never runs a write.
    expect(
      await call('operate_read', 'projectRename', { project: 'conformance', name: 'renamed' })
    ).toEqual({
      ok: false,
      refusal: {
        code: 'input_invalid',
        message: 'name: projectRename is not run by this tool; call it with operate_write',
      },
    });
    expect((await host.deps.projects.codebases.getCodebase(host.codebaseId))?.name).toBe(
      before?.name
    );
    expect(await call('operate_write', 'holdList', {})).toMatchObject({
      refusal: { message: 'name: holdList is not run by this tool; call it with operate_read' },
    });
    expect(await call('operate_read', 'attentionFeed', {})).toMatchObject({
      refusal: {
        message:
          'name: attentionFeed is not run by this tool; call it with attention_list or attention_wait',
      },
    });
  });

  test('operate_read runs runList, which finds a run on no item', async () => {
    const { id } = await host.store.createWorkflowRun({
      workflow_name: 'build',
      user_message: '',
      codebase_id: host.codebaseId,
    });
    await host.store.claimPendingWorkflowRun(id);
    // The tool is named here, not taken from the declaration as `mcpSurface` takes it.
    const answer = await mcpAnswer(
      await mcpRequest(
        operatorApp(host.deps),
        'tools/call',
        {
          name: 'operate_read',
          arguments: { name: 'runList', input: { project: 'conformance', status: ['running'] } },
        },
        await bearer()
      )
    );
    expect(answer.result).toMatchObject({
      isError: false,
      structuredContent: {
        ok: true,
        runs: expect.arrayContaining([expect.objectContaining({ id })]),
      },
    });
  });

  test('operate_read runs runGet, which names the step a run failed at and why', async () => {
    const { id } = await host.store.createWorkflowRun({
      workflow_name: 'build',
      user_message: '',
      codebase_id: host.codebaseId,
    });
    await host.store.claimPendingWorkflowRun(id);
    const started = startNodeExecution({
      runId: id,
      path: 'checks',
      node: { id: 'checks', kind: 'exec', runtime: 'sh', script: 'false' },
      invocation: newNodeInvocation(),
    });
    await host.store.persistWorkflowEvent(
      serializeNodeStateRecord(
        finishNodeExecution(started, { status: 'failed', error: 'The suite does not pass' }, {})
      )
    );
    await host.store.failWorkflowRun(id, 'DAG failed at checks');
    // As above, the tool is named here: a run read must stay one that `operate_read` runs.
    const answer = await mcpAnswer(
      await mcpRequest(
        operatorApp(host.deps),
        'tools/call',
        { name: 'operate_read', arguments: { name: 'runGet', input: { run: id } } },
        await bearer()
      )
    );
    expect(answer.result).toMatchObject({
      isError: false,
      structuredContent: {
        ok: true,
        firstFailedNode: 'checks',
        reason: [expect.stringContaining('The suite does not pass')],
      },
    });
  });

  test('attention_wait waits at most its bound, which is also its default', async () => {
    const app = operatorApp(host.deps);
    const call = async (name: string, args: Record<string, unknown>) =>
      mcpAnswer(await mcpRequest(app, 'tools/call', { name, arguments: args }, await bearer()));
    // A wait the caller leaves without a timeout reaches the feed with the bound's default, not
    // core's 240; the feed's run is replaced so the test does not wait.
    const listed = await call('attention_list', {});
    const { cursor } = (listed.result as { structuredContent: { cursor: string } })
      .structuredContent;
    const feed = spyOn(operatorOperations.attentionFeed, 'run').mockImplementation(async () => ({
      ok: true,
      result: { outcome: 'timeout', cursor },
    }));
    try {
      // A timeout says nothing changed, not to work changed items it did not return.
      expect((await call('attention_wait', { after: cursor })).result).toMatchObject({
        structuredContent: {
          ok: true,
          outcome: 'timeout',
          next: 'Nothing changed before the wait ended. Call attention_wait again with after set to this cursor.',
        },
      });
      expect(feed.mock.calls.map(([, input]) => input)).toEqual([
        { after: cursor, timeout: MCP_WAIT_SECONDS },
      ]);
    } finally {
      feed.mockRestore();
    }
    // A longer wait than the bound is refused before anything waits, though core takes 240.
    expect((await call('attention_wait', { after: cursor, timeout: 31 })).result).toMatchObject({
      isError: true,
      structuredContent: {
        ok: false,
        refusal: { code: 'input_invalid', message: expect.stringMatching(/^timeout: /) },
      },
    });
  });

  test('attention_wait refuses a cursor it did not hand out and names attention_list as the way back', async () => {
    const app = operatorApp(host.deps);
    const answer = await mcpAnswer(
      await mcpRequest(
        app,
        'tools/call',
        { name: 'attention_wait', arguments: { after: 'not-a-cursor' } },
        await bearer()
      )
    );
    // Core says to read the feed without after, which attention_wait cannot do.
    expect(answer.result).toMatchObject({
      isError: true,
      structuredContent: {
        ok: false,
        refusal: { code: 'cursor_invalid', message: expect.stringContaining('attention_list') },
      },
    });
  });

  test('initialize and server/discover carry the same instructions, whose first paragraph stands alone in 512 characters', async () => {
    const app = operatorApp(host.deps);
    const initialized = await legacy(app, initialize);
    const discovered = await mcpAnswer(
      await mcpRequest(app, 'server/discover', {}, await bearer())
    );
    const instructions = (initialized.result as { instructions?: unknown }).instructions;
    expect(typeof instructions).toBe('string');
    expect((discovered.result as { instructions?: unknown }).instructions).toBe(instructions);
    // ChatGPT shows only the first 512 characters: they must be whole sentences.
    const [lead = ''] = String(instructions).split('\n\n');
    expect(lead.length).toBeLessThanOrEqual(512);
    expect(lead.endsWith('.')).toBe(true);
    expect(offSurfaceCliText(String(instructions))).toBe(false);
  });

  test('a client that still sends initialize is served by the stateless fallback', async () => {
    const app = operatorApp(host.deps);
    const initialized = await legacy(app, initialize);
    expect(initialized.result).toMatchObject({ serverInfo: { name: 'archon' } });
    const listed = await legacy(app, {
      id: 2,
      method: 'tools/call',
      params: { name: 'attention_list', arguments: {} },
    });
    expect(listed.result).toMatchObject({
      isError: false,
      structuredContent: { ok: true, cursor: expect.any(String) },
    });
    // A list is not a wait: it carries no outcome.
    expect(
      (listed.result as { structuredContent: Record<string, unknown> }).structuredContent
    ).not.toHaveProperty('outcome');
  });

  test('a call without its required input is refused naming each missing field once', async () => {
    const app = operatorApp(host.deps);
    const call = async (name: string, args: Record<string, unknown>) =>
      (
        (
          await mcpAnswer(
            await mcpRequest(app, 'tools/call', { name, arguments: args }, await bearer())
          )
        ).result as { structuredContent: unknown }
      ).structuredContent;
    expect(await call('attention_claim', {})).toEqual({
      ok: false,
      refusal: { code: 'input_invalid', message: 'missing required input: ref' },
    });
    expect(await call('operate_write', { name: 'projectRename', input: {} })).toEqual({
      ok: false,
      refusal: { code: 'input_invalid', message: 'missing required input: project, name' },
    });
  });

  test('resources/list lists the skill and, per operation the operate tools run and no other, a small reference that gives its result schema or names the file that does', async () => {
    const app = operatorApp(host.deps);
    const listedSkills = await mcpAnswer(await mcpRequest(app, 'skills/list', {}, await bearer()));
    const skills = (listedSkills.result as { skills: { frontmatter: { name: string } }[] }).skills;
    expect(skills.map(skill => skill.frontmatter.name)).toEqual([ATTENTION_SKILL_NAME]);

    const listed = await mcpAnswer(await mcpRequest(app, 'resources/list', {}, await bearer()));
    const resources = (listed.result as { resources: { uri: string; name: string }[] }).resources;
    // An operation with a tool of its own has no reference: its tool's inputSchema is its input,
    // so no reference can disagree with the tool's bound.
    const ownTool = new Set<string>(Object.values(MCP_OPERATION_TOOLS).map(t => t.operation));
    const operated = operationNames(operatorOperations).filter(
      name => modelMayCall(operatorOperations[name]) && !ownTool.has(name)
    );
    const read = async (name: string) => {
      const uri = resources.find(resource => resource.name === name)?.uri ?? '';
      const answer = await mcpAnswer(
        await mcpRequest(app, 'resources/read', { uri }, await bearer())
      );
      return (answer.result as { contents: { text: string }[] }).contents[0]?.text ?? '';
    };

    // Each reference is a small read and carries its operation's result schema, or names the
    // second file that does.
    const schemaIn = (text: string) =>
      JSON.parse(/^```json\n(.*)\n```$/m.exec(text)?.[1] ?? 'null') as unknown;
    const resultOf = (text: string) => text.slice(text.indexOf('\n## Result\n'));
    const expectedNames = ['SKILL.md'];
    for (const name of operated) {
      const path = `references/operations/${name}.md`;
      const resultPath = `references/operations/${name}.result.md`;
      const text = await read(path);
      expect(text.length, name).toBeLessThanOrEqual(16 * 1024);
      const result = resultOf(text);
      const split = result.includes(resultPath);
      expectedNames.push(path, ...(split ? [resultPath] : []));
      const { $schema: _dialect, ...schema } = z.toJSONSchema(operatorOperations[name].result, {
        reused: 'ref',
      });
      expect(schemaIn(split ? await read(resultPath) : result), name).toEqual(schema);
    }
    expect(resources.map(resource => resource.name).sort()).toEqual(expectedNames.sort());

    // The fields the skill tells an agent to act on are in the reference itself, where it says.
    const inline = async (name: string) =>
      schemaIn(resultOf(await read(`references/operations/${name}.md`))) as ResultSchema;
    const set = (await inline('holdSet')).properties;
    expect(set).toHaveProperty('alreadySet');
    expect(set?.hold?.properties).toHaveProperty('setId');
    expect((await inline('holdAllow')).properties).toHaveProperty('drainedHosts');
    const withdrawn = new Map(
      (await inline('holdWithdraw')).oneOf?.map(({ properties = {} }) => [
        properties.withdrawn?.const,
        Object.keys(properties),
      ])
    );
    expect(withdrawn.get('hold')).toEqual(expect.arrayContaining(['drainedHosts', 'setByOther']));
    expect(withdrawn.get('allow')).toContain('drainedHosts');
    expect(withdrawn.get('allow')).not.toContain('setByOther');
    // A reference whose schema is in a second file still names the fields.
    expect(await read('references/operations/runGet.md')).toContain('firstFailedNode');

    // Each reference names the operate tool that runs it.
    expect(await read('references/operations/projectRename.md')).toContain(
      'Run it with operate_write.'
    );
    expect(await read('references/operations/holdList.md')).toContain('Run it with operate_read.');

    // No skill file carries CLI text a model with no shell could not act on.
    const texts = await Promise.all(
      resources.map(async ({ name }) => ({ name, text: await read(name) }))
    );
    expect(texts.filter(({ text }) => offSurfaceCliText(text)).map(({ name }) => name)).toEqual([]);

    // The skill says what each kind is, and whether it takes an answer, from the rule.
    const manual = await read('SKILL.md');
    for (const [kind] of Object.entries(attentionQueueItemVariants))
      expect({
        kind,
        line: manual.match(new RegExp(`^- \`${kind}\`: .*$`, 'm'))?.[0].includes('Takes an answer'),
      }).toEqual({
        kind,
        line: kindTakesAnswer(kind as AttentionQueueItem['kind']),
      });
  });

  test('the skill as files, from core and from the archive, is what /mcp serves', async () => {
    const app = operatorApp(host.deps);
    const listed = await mcpAnswer(await mcpRequest(app, 'resources/list', {}, await bearer()));
    const resources = (listed.result as { resources: { uri: string; name: string }[] }).resources;
    const served = Object.fromEntries(
      await Promise.all(
        resources.map(async ({ uri, name }) => {
          const answer = await mcpAnswer(
            await mcpRequest(app, 'resources/read', { uri }, await bearer())
          );
          const text = (answer.result as { contents: { text: string }[] }).contents[0]?.text;
          return [`${ATTENTION_SKILL_NAME}/${name}`, text];
        })
      )
    );
    expect(attentionSkillTree()).toEqual(served);

    const path = `/mcp/skills/${ATTENTION_SKILL_NAME}.tar.gz`;
    const archive = await app.request(path, { headers: await bearer() });
    expect(archive.status).toBe(200);
    const files = await new Bun.Archive(await archive.blob()).files();
    const unpacked = Object.fromEntries(
      await Promise.all([...files].map(async ([name, file]) => [name, await file.text()]))
    );
    expect(unpacked).toEqual(served);

    expect((await app.request(path)).status).toBe(401);
  });
}

/**
 * An operator's walk through one ask with one token: wait from a cursor an earlier request
 * returned, get, claim, release, claim again, answer. Each step that records someone records the token's
 * name, and the answer records that it came through MCP.
 */
function mcpAttentionWalk(host: ConformanceHost): void {
  test('wait, get, claim, release and answer with one token record its operator', async () => {
    const { createOperatorToken } = await import('@archon/core/db/operator-tokens');
    const { token } = await createOperatorToken('walker');
    const app = operatorApp(host.deps);
    const tool = async (name: string, args: Record<string, unknown>) => {
      const answer = await mcpAnswer(
        await mcpRequest(
          app,
          'tools/call',
          { name, arguments: args },
          { authorization: `Bearer ${token}` }
        )
      );
      return (answer.result as { structuredContent: Record<string, unknown> }).structuredContent;
    };

    const listed = await tool('attention_list', { project: 'conformance' });
    expect(listed).not.toHaveProperty('outcome');
    const { cursor } = listed as { cursor: string };
    const run = await host.store.createWorkflowRun({
      workflow_name: 'plan',
      user_message: '',
      codebase_id: host.codebaseId,
      item_key: 'mcp-walk',
    });
    await host.store.claimPendingWorkflowRun(run.id);
    await host.store.completeWorkflowRun(run.id, { duration_ms: 1 }, undefined, {
      asks: [
        {
          question: 'Ship it?',
          context: 'An MCP operator walks one ask.',
          options: [
            { id: 'ship', does: 'Ship it.', cost: 'None.' },
            { id: 'hold', does: 'Hold it.', cost: 'It waits.' },
          ],
          recommendation: { option: 'ship', why: 'It is green.' },
          artifacts: [],
        },
      ],
    });
    const ask = (await host.store.listOpenItemAsks()).find(
      entry => !isAttentionDegraded(entry) && entry.runId === run.id
    );
    if (ask === undefined || isAttentionDegraded(ask)) throw new Error('the ask did not open');
    const ref = askItemRef(ask.id);

    const waited = await tool('attention_wait', {
      after: cursor,
      timeout: 5,
      project: 'conformance',
    });
    expect(waited).toMatchObject({
      ok: true,
      outcome: 'changed',
      next: 'Work the changed items, then call attention_wait again with after set to this cursor.',
    });
    expect((waited.open as string[]).includes(ref)).toBe(true);

    expect(await tool('attention_get', { ref })).toMatchObject({ ok: true });
    const claim = { ok: true, claim: { by: { declared: 'walker' } }, renewed: false };
    expect(await tool('attention_claim', { ref })).toMatchObject(claim);
    // Given up and taken again: a release frees it, so the next claim is a new one.
    expect(await tool('attention_release', { ref })).toMatchObject({ ok: true, unchanged: false });
    expect(await tool('attention_claim', { ref })).toMatchObject(claim);
    expect(await tool('attention_answer', { ref, choose: ['ship'] })).toMatchObject({ ok: true });
    expect((await host.store.getItemAsk(askIdOfRef(ref) ?? ''))?.closed).toMatchObject({
      as: 'answered',
      act: { by: { declared: 'walker' }, via: 'mcp' },
    });
  });
}

/** An MCP agent driving a batch that stops on a caller lookup failure gets structured outcomes. */
function mcpInterruptedBatch(host: ConformanceHost): void {
  test('a batch interrupted by a caller lookup failure replies with one structured outcome per run', async () => {
    const item = 'mcp-batch-lookup';
    const users = await import('@archon/core/db/users');
    const owner = await users.findOrCreateUserByPlatformIdentity(
      'web',
      'mcp-batch-owner',
      'mcp-batch-owner'
    );
    const runIds: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const run = await host.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        codebase_id: host.codebaseId,
        origin: { userId: owner.id },
        item_key: item,
      });
      runIds.push(run.id);
    }
    const cause = new Error('synthetic role lookup interruption');
    const lookup = spyOn(users, 'getUserById')
      .mockResolvedValueOnce(owner)
      .mockRejectedValueOnce(cause);
    try {
      const reply = await callOperate(
        OPERATE_TOOLS.operate_write,
        host.deps,
        { name: 'runCancel', input: { project: 'conformance', item, all: true } },
        { kind: 'user', userId: owner.id }
      );
      expect(reply).toEqual({
        ok: false,
        error: expect.stringContaining('already applied'),
        outcomes: [
          {
            runId: runIds[0],
            outcome: 'applied',
            result: expect.objectContaining({ runId: runIds[0], stop: 'pending' }),
          },
          { runId: runIds[1], outcome: 'not_attempted' },
          { runId: runIds[2], outcome: 'not_attempted' },
        ],
      });
      expect((await host.store.getWorkflowRun(runIds[0]!))?.status).toBe('cancelled');
      expect((await host.store.getWorkflowRun(runIds[1]!))?.status).toBe('pending');
      expect((await host.store.getWorkflowRun(runIds[2]!))?.status).toBe('pending');
    } finally {
      lookup.mockRestore();
    }
  });
}

runOperatorConformance(
  'MCP',
  ({ deps }) => mcpSurface(operatorApp(deps)),
  [mcpCallers, mcpCatalog, mcpAttentionWalk, mcpInterruptedBatch],
  { namesOperator: true, transcribed: true }
);

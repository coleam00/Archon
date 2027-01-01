import { describe, expect, test } from 'bun:test';
import { nativeToolInputParser } from '@archon/provider-contract';
import { echoOperations } from '../operations/operation.test-fixture';
import { modelMayCall } from '../operations/model-surfaces';
import { operationNames } from '../operations/operation';
import { operatorOperations, type OperatorDeps } from '../operations/operator-operations';
import { UserLookupFailedError } from '../operations/run-authorization';
import { invokeOperationTool, operationTools, toolInputSchema } from './operation-tools';
import { CLI_TEXT } from './operation-tools.test-fixture';

const operator = { kind: 'operator' } as const;

describe('operationTools', () => {
  test('a table entry no chat code names is a chat tool that runs and refuses with its own code', async () => {
    const [echo] = operationTools(echoOperations, {}, operator, 'chat_tool');
    expect(echo?.name).toBe('testEcho');
    expect(echo?.description).toStartWith('Echo a value.');
    expect(echo?.inputSchema).toMatchObject({
      jsonSchema: {
        type: 'object',
        required: ['value'],
        properties: { value: { type: 'string', description: 'The value to echo' } },
      },
    });
    if (echo === undefined) throw new Error('no testEcho tool');
    const call = async (input: Record<string, unknown>) =>
      JSON.parse(await echo.handler(nativeToolInputParser(echo.inputSchema).parse(input)));
    expect(await call({ value: 'ab', times: 2 })).toEqual({ ok: true, value: 'abab' });
    expect(await call({ value: 'no' })).toMatchObject({
      ok: false,
      refusal: { code: 'echo_refused' },
    });
    expect(await call({ times: 2 })).toMatchObject({
      ok: false,
      refusal: { code: 'input_invalid' },
    });
  });

  test('every operator operation a model may call is a tool named as its entry, and no other, with an object schema every provider takes', () => {
    // Building the tools reads no deps; only a call does.
    const tools = operationTools(operatorOperations, {} as OperatorDeps, operator, 'chat_tool');
    expect(tools.map(tool => tool.name)).toEqual(
      operationNames(operatorOperations).filter(name => modelMayCall(operatorOperations[name]))
    );
    // Its answer is the token itself, which would stay in the transcript.
    expect(tools.map(tool => tool.name)).not.toContain('operatorTokenCreate');
    for (const tool of tools) {
      expect(nativeToolInputParser(tool.inputSchema)).toBeDefined();
      expect(tool.inputSchema).toMatchObject({ jsonSchema: { type: 'object' } });
    }
  });

  test("a tool states who may use it as its entry's permission: a start is not an act on a run", () => {
    const tools = operationTools(operatorOperations, {} as OperatorDeps, operator, 'chat_tool');
    const described = (name: string): string =>
      tools.find(tool => tool.name === name)?.description ?? '';
    expect(described('runStart')).toContain('Any identified caller may use it;');
    expect(described('runStart')).not.toContain('Refused unless the caller started the run');
    expect(described('runRestart')).toContain(
      'Refused unless the caller started the run or its role is operator or admin.'
    );
  });

  test('every input of every operator operation has a description, also where no model may call it', () => {
    const undescribed = operationNames(operatorOperations).flatMap(name => {
      const { properties = {} } = toolInputSchema(operatorOperations[name]) as {
        properties?: Record<string, { description?: string }>;
      };
      return Object.entries(properties).flatMap(([key, { description }]) =>
        description ? [] : [`${name}.${key}`]
      );
    });
    expect(undescribed).toEqual([]);
  });

  test('no tool or input description is CLI text: no flag, placeholder, exit code or command', () => {
    const tools = operationTools(operatorOperations, {} as OperatorDeps, operator, 'chat_tool');
    const texts = tools.flatMap(tool => {
      const { properties } = (tool.inputSchema as { jsonSchema: { properties: object } })
        .jsonSchema;
      return [
        `${tool.name}: ${tool.description}`,
        ...Object.entries(properties as Record<string, { description?: string }>).map(
          ([key, prop]) => `${tool.name}.${key}: ${prop.description ?? ''}`
        ),
      ];
    });
    expect(texts.filter(text => CLI_TEXT.test(text))).toEqual([]);
  });

  test("a union input's variants merge into one object that requires only what every variant requires", () => {
    const tools = operationTools(operatorOperations, {} as OperatorDeps, operator, 'chat_tool');
    const cancel = tools.find(tool => tool.name === 'runCancel');
    expect(cancel?.inputSchema).toMatchObject({
      jsonSchema: {
        type: 'object',
        required: [],
        properties: { run: { type: 'string' }, project: {}, item: {}, all: {} },
        additionalProperties: false,
      },
    });
  });

  test('a batch interrupted by a caller lookup failure replies with its structured outcomes', async () => {
    const outcomes = [
      { runId: 'run-1', outcome: 'applied' as const, result: { runId: 'run-1' } },
      { runId: 'run-2', outcome: 'not_attempted' as const },
    ];
    const failing = {
      ...echoOperations.testEcho,
      run: async (_deps: object) => {
        throw new UserLookupFailedError(
          new Error('database down'),
          'Archon could not verify the caller for every run.',
          outcomes
        );
      },
    };
    expect(
      await invokeOperationTool(
        { testEcho: failing },
        {},
        'testEcho',
        { value: 'x' },
        operator,
        'mcp'
      )
    ).toEqual({
      ok: false,
      error: 'Archon could not verify the caller for every run.',
      outcomes,
    });
  });
});

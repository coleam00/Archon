// @archon-test-isolated
/**
 * The chat `attention` tool as a conformance surface for label: each label input goes in as
 * the tool's flat arguments, through the parser its declared input schema builds (as every
 * provider parses a call) and its handler, and the outcome is read back from the reply's
 * JSON line. A call the parser refuses is the provider's failed tool call, read as
 * `input_invalid`. Chat answers in prose, so the other operations run on core here; their
 * own surfaces are covered by the core, CLI and HTTP suites.
 */
import { nativeToolInputParser } from '@archon/provider-contract';
import {
  coreSurface,
  runOperatorConformance,
  type SurfaceOutcome,
} from '../operations/operation.conformance';
import { operatorOperations } from '../operations/operator-operations';
import { buildAttentionTool } from './attention-tool';

runOperatorConformance('chat', ({ deps, users }) => {
  const core = coreSurface(operatorOperations, deps, users);
  const tool = buildAttentionTool({
    actor: { kind: 'operator' },
    operations: deps.operations,
    queue: deps.queue,
    resolveProject: async spec => {
      throw new Error(`No project resolves here: '${spec}'.`);
    },
    codebaseId: null,
  });
  const parser = nativeToolInputParser(tool.inputSchema);
  return {
    call: async (name, input) => {
      if (name !== 'attentionLabel') return core.call(name, input);
      const { ref, set, unset, ...rest } = input;
      const args = parser.safeParse({
        ...rest,
        action: 'label',
        ...(ref === undefined ? {} : { item: ref }),
        ...(set === undefined ? {} : { set: JSON.stringify(set) }),
        ...(unset === undefined ? {} : { unset: JSON.stringify(unset) }),
      });
      if (!args.success)
        return { ok: false, refusal: { code: 'input_invalid', message: args.error.message } };
      const reply = await tool.handler(args.data);
      const printed = JSON.parse(reply.split('\n').at(-1) ?? '') as { ok: boolean } & Record<
        string,
        unknown
      >;
      if (!printed.ok) return printed as unknown as SurfaceOutcome;
      const { ok: _ok, ...result } = printed;
      return { ok: true, result };
    },
  };
});

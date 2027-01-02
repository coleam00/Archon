import { STORED_LOOP_KIND } from '@archon/paths/stored-loop-kind';
import { waitQuestionTokens, type WaitQuestionValues } from '../../../workflow-variables';
import { inputRefToken, substituteTemplate } from '../../../output-ref';
import {
  readWorkflowWaitContext,
  type WorkflowAttentionWaitContext,
} from '../../../schemas/workflow-run';
import { nodeTemplateReferences, substituteWaitMessage } from '../../references';
import { waitCondition, type WaitNode } from '../../../schemas/wait-node';
import type { WaitLoopOwner } from './wait';
import type { RunLayersContext } from '../../run-context';
import { loopScopeTokens } from '../../loop-scope';

interface WaitMessageRenderer {
  render: (text: string) => string;
  pauseFields: Pick<WorkflowAttentionWaitContext, 'loopQuestionReferences'>;
}

function questionValues(ctx: RunLayersContext): WaitQuestionValues {
  return {
    workflowId: ctx.workflowRun.id,
    artifactsDir: ctx.artifactsDir,
    stateDir: ctx.stateDir,
  };
}

/** Freeze only loop references: current upstream outputs must still be observed on resume. */
function attentionMessageRenderer(
  ctx: RunLayersContext,
  persisted?: WorkflowAttentionWaitContext
): WaitMessageRenderer {
  const references = { ...persisted?.loopQuestionReferences };
  const frozen = (match: RegExpExecArray): string => {
    if (!Object.hasOwn(references, match[0])) {
      throw new Error(
        `Cannot validate answered loop wait: missing question reference '${match[0]}'. Restart the run to ask a fresh question.`
      );
    }
    return references[match[0]];
  };
  return {
    pauseFields: { loopQuestionReferences: references },
    render: text => {
      const { before, after } = nodeTemplateReferences(text, ctx);
      const referenceTokens = loopScopeTokens({ loopPrevOutputs: undefined }, 'prompt').map(
        token => ({
          pattern: token.pattern,
          resolve: persisted !== undefined ? frozen : (match: RegExpExecArray) => match[0],
        })
      );
      const loopTokens =
        persisted !== undefined
          ? referenceTokens
          : [...before, ...referenceTokens].map(token => ({
              pattern: token.pattern,
              resolve: (match: RegExpExecArray) => {
                const value = token.resolve(match);
                if (value !== undefined) references[match[0]] = value;
                return value;
              },
            }));
      return substituteTemplate(text, [
        ...loopTokens,
        ...waitQuestionTokens(questionValues(ctx)),
        inputRefToken(ctx.inputs),
        ...after,
      ]);
    },
  };
}

export function waitMessageRenderer(
  ctx: RunLayersContext,
  node: WaitNode,
  owner: WaitLoopOwner | undefined
): WaitMessageRenderer {
  const isQuestion = waitCondition(node.wait).kind === 'attention';
  if (owner === undefined || !isQuestion) {
    const values = isQuestion ? questionValues(ctx) : undefined;
    return {
      render: text => substituteWaitMessage(text, ctx, ctx.inputs, values),
      pauseFields: {},
    };
  }
  const raw = readWorkflowWaitContext(ctx.workflowRun.metadata?.wait);
  const persisted =
    raw?.owner === STORED_LOOP_KIND &&
    raw.nodeId === owner.groupId &&
    raw.bodyWaitId === node.id &&
    raw.iteration === owner.iteration &&
    raw.kind === 'attention'
      ? raw
      : undefined;
  return attentionMessageRenderer(ctx, persisted);
}

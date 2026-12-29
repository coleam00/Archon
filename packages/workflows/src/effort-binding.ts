/**
 * The setting a run's effort came from, and how a refusal names it. Kept apart from
 * model-validation so the binding vocabulary has one owner that the issue union, run
 * preflight and doctor all read.
 */
import type { TierName } from './schemas/model-binding';

/** The setting that gave a node its effort: what an `effort-not-offered` issue names. */
export type EffortBinding =
  | { kind: 'tier'; name: TierName }
  | { kind: 'alias'; name: string }
  | { kind: 'node'; nodeId: string }
  | { kind: 'workflow' }
  /** `assistants.<provider>.modelReasoningEffort`, read when nothing else sets an effort. */
  | { kind: 'assistant-default'; provider: string };

/** The provider's listing proves the bound model does not offer the effort. */
export interface EffortNotOfferedIssue {
  kind: 'effort-not-offered';
  binding: EffortBinding;
  provider: string;
  model: string;
  effort: string;
  offered: readonly string[];
  field: 'effort';
}

/** How a refusal names the binding, and where the operator changes it. */
function bindingWords(binding: EffortBinding): [subject: string, remedy: string] {
  switch (binding.kind) {
    case 'tier':
      return [`Tier '${binding.name}'`, 'in Settings or with `archon ai tier set`'];
    case 'alias':
      return [`Alias '${binding.name}'`, 'in Settings or with `archon ai alias set`'];
    case 'node':
      return [`Node '${binding.nodeId}'`, "in the node's `effort:` and `model:`"];
    case 'workflow':
      return ['The workflow', "in the workflow's `effort:` and `model:`"];
    case 'assistant-default':
      return [
        `assistants.${binding.provider}.modelReasoningEffort`,
        `in \`assistants.${binding.provider}\` in config.yaml`,
      ];
  }
}

/**
 * Unlike the other preset issues, which a caller prefixes with the binding's name, this one
 * names its binding itself: run preflight and doctor report it as it stands.
 */
export function effortNotOfferedMessage(issue: EffortNotOfferedIssue): string {
  const [subject] = bindingWords(issue.binding);
  const offered = issue.offered.length > 0 ? issue.offered.join(', ') : 'none';
  return (
    `${subject} sets effort '${issue.effort}' on ${issue.provider} model '${issue.model}', ` +
    `which the model does not offer. Offered: ${offered}. ${effortNotOfferedFix(issue)}`
  );
}

/** The repair in {@link effortNotOfferedMessage}. */
export function effortNotOfferedFix({ binding }: EffortNotOfferedIssue): string {
  const [, remedy] = bindingWords(binding);
  return `Change the effort or the model ${remedy}.`;
}

import type { DagNode } from '../schemas';
import { PRIOR_OUTPUT_PATH_SOURCE, CURRENT_OUTPUT_PATH_SOURCE } from '../output-ref';
import { scanShellDollars, type ShellDollar } from '../shell-scan';
import { visitNodeTemplateSlots } from '../template-walker';
import type { ResourceValidation } from './context';

/**
 * Shell slots that wrap an output substitution in quotes, or leave it bare where it can
 * word-split. Archon already shell-quotes the value it substitutes.
 */
export function validateShellOutputRefs(validation: ResourceValidation, node: DagNode): void {
  visitNodeTemplateSlots(
    node,
    slot => {
      if (slot.surface !== 'shell') return;
      const { quoted, bare } = shellOutputRefWarnings(slot.value);
      if (bare) {
        validation.issues.push({
          level: 'warning',
          code: 'shell_output_ref',
          nodeId: node.id,
          field: slot.path,
          message:
            'A bare $nodeId.output / $LOOP_PREV.nodeId.output substitution can word-split and expand globs when a large output spills to a file',
          hint: 'Assign, then quote the variable: `var=$node.output.field; printf "%s" "$var"` (or `var=$LOOP_PREV.node.output.field`). The reference must be the whole assignment value.',
        });
      }
      if (!quoted) return;
      validation.issues.push({
        level: 'warning',
        code: 'shell_output_ref',
        nodeId: node.id,
        field: slot.path,
        message:
          '`"$nodeId.output"` / `\'$nodeId.output\'` / `"$LOOP_PREV.nodeId.output"` / `\'$LOOP_PREV.nodeId.output\'` — wrapping a substitution that is already shell-quoted by Archon produces the wrong value',
        hint: 'Assign, then quote the variable: `var=$node.output.field; printf "%s" "$var"` or `var=$LOOP_PREV.node.output.field; printf "%s" "$var"`. Numeric/boolean fields are injected raw, but the rule is uniform.',
      });
    },
    // Body nodes of a loop_group are validated on their own; recursing would double-report.
    { recursive: false }
  );
}

interface ShellOutputRefWarnings {
  quoted: boolean;
  bare: boolean;
}

const OUTPUT_REF = new RegExp(`${PRIOR_OUTPUT_PATH_SOURCE}|${CURRENT_OUTPUT_PATH_SOURCE}`, 'g');
const SHELL_NAME_ASSIGNMENT = /^[a-zA-Z_][a-zA-Z0-9_]*=/;

// Shell slots share the executor's size-dependent substitution contract. Heredoc contents
// are left alone, including refs inside a quoted $(cat <<EOF) wrapper.
function shellOutputRefWarnings(body: string): ShellOutputRefWarnings {
  const warnings = { quoted: false, bare: false };
  const dollars = scanShellDollars(body);
  for (const match of body.matchAll(OUTPUT_REF)) {
    const dollar = dollars.get(match.index);
    if (dollar === undefined || dollar.context === 'comment' || dollar.inHeredoc) continue;
    if (isWrappedInQuotes(body, dollar)) warnings.quoted = true;
    else if (!isWholeAssignmentValue(body, dollar, match)) warnings.bare = true;
  }
  return warnings;
}

/** The ref sits inside quotes the author opened at an operand boundary: `"$n.output"`. */
function isWrappedInQuotes(body: string, { quoteStart }: ShellDollar): boolean {
  return quoteStart !== undefined && (quoteStart === 0 || /[=\s]/.test(body[quoteStart - 1]));
}

/** The ref is the entire value of a plain assignment, such as `var=$n.output`. */
function isWholeAssignmentValue(
  body: string,
  { words, wordStart }: ShellDollar,
  ref: RegExpExecArray
): boolean {
  const precedingAssignments =
    words[0] === 'export' || words[0] === 'local' ? words.slice(1) : words;
  const assignment =
    /^[a-zA-Z_][a-zA-Z0-9_]*=$/.test(body.slice(wordStart, ref.index)) &&
    precedingAssignments.every(word => SHELL_NAME_ASSIGNMENT.test(word));
  const next = body[ref.index + ref[0].length];
  return assignment && (next === undefined || /[\s;&|)<>]/.test(next));
}

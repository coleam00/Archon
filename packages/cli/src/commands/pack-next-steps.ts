/**
 * The generated files of `archon pack bindings`, and the steps it prints that register each
 * kind: `trigger add` for a file the engine reads from the triggers directory (`registeredAs`)
 * and `trigger schedule install` for a timer unless `--apply` did, `trigger fire` to check a
 * timer or start a fire-only file, `item order` for one that takes orders, and the plugin
 * config for an event binding.
 */
import { shellWord } from '@archon/workflows/shell-word';
import type { PackBindingKind } from '@archon/workflows/schemas/pack-bindings';
import type { Target } from './pack-target';

const ORDER_COMMAND = 'archon item order --url <url>';

export interface Generated {
  id: string;
  kind: PackBindingKind;
  path: string;
  document: unknown;
  /** The outcome a run-ended file starts on; one file per outcome. */
  outcome?: string;
  /** The option an asks-settled file starts on; one file per option, when it names any. */
  option?: string;
  /** Set when a fire-only file takes orders (`order` in the pack's binding). */
  order?: true;
  /** The logins `--labellers` limited this label binding to, when it did. */
  labellers?: string[];
}

/**
 * What the engine reads `item` from the triggers directory as, or null for a file it does not
 * read there: the one rule for which files an apply registers.
 */
export function registeredAs({
  kind,
  order,
}: Generated): 'run_ended' | 'asks_settled' | 'order' | null {
  if (kind === 'run_ended' || kind === 'asks_settled') return kind;
  return order === true ? 'order' : null;
}

/** How to register files the engine reads from the triggers directory. */
function triggerAddSteps(files: readonly Generated[], heading: string, starts: string): string[] {
  if (files.length === 0) return [];
  return [
    '',
    `${heading}. Add each to the triggers directory, where it is active at once: it starts its workflow ${starts}. Then list and check them with \`archon trigger check\`; \`archon trigger remove <binding id>\` turns one off. \`--apply\` does all of this for the pack's whole set:`,
    ...files.map(
      item =>
        `  archon trigger add ${shellWord(item.path)}${item.outcome !== undefined ? `  # outcome '${item.outcome}'` : item.option !== undefined ? `  # option '${item.option}'` : ''}`
    ),
  ];
}

/**
 * What registers each file. An apply has registered those the engine reads (`registeredAs`), and
 * its plan has scheduled each timer or printed the command that does.
 */
export function nextSteps(
  generated: readonly Generated[],
  target: Target,
  applied: boolean
): string[] {
  const orders = generated.filter(g => registeredAs(g) === 'order');
  const lines = applied
    ? orders.length === 0
      ? []
      : [
          '',
          'Order bindings. An operator orders an item of the repository with:',
          `  ${ORDER_COMMAND}`,
        ]
    : [
        ...triggerAddSteps(
          generated.filter(g => registeredAs(g) === 'run_ended'),
          'Run-ended bindings',
          'when a run on an item ends with its outcome'
        ),
        ...triggerAddSteps(
          generated.filter(g => registeredAs(g) === 'asks_settled'),
          'Asks-settled bindings',
          'when the asks a run left on an item are settled'
        ),
        ...triggerAddSteps(orders, 'Order bindings', `when an operator runs \`${ORDER_COMMAND}\``),
      ];
  const timers = generated.filter(g => g.kind === 'timer');
  const events = generated.filter(g => g.kind === 'event');
  if (timers.length > 0 && applied) {
    lines.push('', 'Timer bindings. Fire each once to check it:');
    for (const timer of timers)
      lines.push(`  archon trigger fire --binding ${shellWord(timer.path)}`);
  } else if (timers.length > 0) {
    lines.push(
      '',
      'Timer bindings. Fire each once to check it, then schedule it. `schedule install` uses launchd on macOS, a systemd user timer on Linux and Task Scheduler on Windows; on another host it prints the command to schedule by hand. `--apply --schedule` schedules them all:'
    );
    for (const timer of timers) {
      lines.push(
        `  archon trigger fire --binding ${shellWord(timer.path)}`,
        `  archon trigger schedule install --config ${shellWord(timer.path)}`
      );
    }
  }
  const fires = generated.filter(g => g.kind === 'fire');
  if (fires.length > 0) {
    lines.push(
      '',
      'Fire-only bindings. Nothing schedules these; a run or an operator starts each with:'
    );
    lines.push(...fires.map(fire => `  archon trigger fire --binding ${shellWord(fire.path)}`));
  }
  if (events.length > 0) {
    lines.push(
      '',
      `Event bindings. Add each file's "binding" object to "bindings" in the GitHub source plugin's "config", in the file ARCHON_WEBHOOK_SOURCES names. The source's entry also needs "observe": {"everySeconds": 180}, beside "config": a server that receives its webhooks does not start without it when a read serves a binding, and the process that observes needs a GitHub credential to read with. A server starts them when its install's trigger host is ${target.hostId} (trigger whoami prints it):`
    );
    for (const event of events) lines.push(`  ${event.path}`);
  }
  return lines;
}

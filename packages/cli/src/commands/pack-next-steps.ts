/**
 * The generated files of `archon pack bindings`, and the steps it prints that register each
 * kind: `trigger add` for a run-ended or asks-settled file and `trigger schedule install` for
 * a timer unless `--apply` did, `trigger fire` to check a timer or start a fire-only file,
 * and the plugin config for an event binding.
 */
import type { PackBindingKind } from '@archon/workflows/schemas/pack-bindings';
import type { Target } from './pack-target';

export interface Generated {
  id: string;
  kind: PackBindingKind;
  path: string;
  document: unknown;
  /** The outcome a run-ended file starts on; one file per outcome. */
  outcome?: string;
  /** The option an asks-settled file starts on; one file per option, when it names any. */
  option?: string;
  /** The logins `--labellers` limited this label binding to, when it did. */
  labellers?: string[];
}

/** A POSIX shell word for a path the operator chose, which may hold spaces or quotes. */
function shellQuote(path: string): string {
  return `'${path.replaceAll("'", `'\\''`)}'`;
}

/** How to register files the engine reads from the triggers directory. */
function triggerAddSteps(files: readonly Generated[], heading: string, starts: string): string[] {
  if (files.length === 0) return [];
  return [
    '',
    `${heading}. Add each to the triggers directory, where it is active at once: it starts its workflow ${starts}. Then list and check them with \`archon trigger check\`; \`archon trigger remove <binding id>\` turns one off. \`--apply\` does all of this for the pack's whole set:`,
    ...files.map(
      item =>
        `  archon trigger add ${shellQuote(item.path)}${item.outcome !== undefined ? `  # outcome '${item.outcome}'` : item.option !== undefined ? `  # option '${item.option}'` : ''}`
    ),
  ];
}

/**
 * What registers each file. An apply has registered the run-ended and asks-settled ones, and
 * its plan has scheduled each timer or printed the command that does.
 */
export function nextSteps(
  generated: readonly Generated[],
  target: Target,
  applied: boolean
): string[] {
  const lines = applied
    ? []
    : [
        ...triggerAddSteps(
          generated.filter(g => g.kind === 'run_ended'),
          'Run-ended bindings',
          'when a run on an item ends with its outcome'
        ),
        ...triggerAddSteps(
          generated.filter(g => g.kind === 'asks_settled'),
          'Asks-settled bindings',
          'when the asks a run left on an item are settled'
        ),
      ];
  const timers = generated.filter(g => g.kind === 'timer');
  const events = generated.filter(g => g.kind === 'event');
  if (timers.length > 0 && applied) {
    lines.push('', 'Timer bindings. Fire each once to check it:');
    for (const timer of timers)
      lines.push(`  archon trigger fire --binding ${shellQuote(timer.path)}`);
  } else if (timers.length > 0) {
    lines.push(
      '',
      'Timer bindings. Fire each once to check it, then schedule it. `schedule install` uses launchd on macOS, a systemd user timer on Linux and Task Scheduler on Windows; on another host it prints the command to schedule by hand. `--apply --schedule` schedules them all:'
    );
    for (const timer of timers) {
      lines.push(
        `  archon trigger fire --binding ${shellQuote(timer.path)}`,
        `  archon trigger schedule install --config ${shellQuote(timer.path)}`
      );
    }
  }
  const fires = generated.filter(g => g.kind === 'fire');
  if (fires.length > 0) {
    lines.push(
      '',
      'Fire-only bindings. Nothing schedules these; a run or an operator starts each with:'
    );
    lines.push(...fires.map(fire => `  archon trigger fire --binding ${shellQuote(fire.path)}`));
  }
  if (events.length > 0) {
    lines.push(
      '',
      `Event bindings. Add each file's "binding" object to "bindings" in the GitHub source plugin's "config", in the file ARCHON_WEBHOOK_SOURCES names. A server starts them when its trigger host is ${target.hostId}: its ARCHON_TRIGGER_HOST, or its machine's host name when that is unset:`
    );
    for (const event of events) lines.push(`  ${event.path}`);
  }
  return lines;
}

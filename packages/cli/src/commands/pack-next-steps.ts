/**
 * The generated files of `archon pack bindings`, and the steps it prints that register each
 * kind: `trigger add` for a file the engine reads from the triggers directory (`registeredAs`)
 * and `trigger schedule install` for a timer unless `--apply` did, `trigger fire` to check a
 * timer or start a fire-only file, `item order` for one that takes orders, and `event add` for
 * an event binding unless `--apply` registered it.
 */
import { shellWord } from '@archon/paths/shell-word';
import type { PackBindingKind } from '@archon/workflows/schemas/pack-bindings';
import type { Target } from './pack-target';

const ORDER_COMMAND = 'archon item order --url <url>';

export interface Generated {
  id: string;
  kind: PackBindingKind;
  path: string;
  document: Record<string, unknown>;
  /** The outcome a run-ended file starts on; one file per outcome. */
  outcome?: string;
  /** The option an asks-settled file starts on; one file per option, when it names any. */
  option?: string;
  /** Set when a fire-only file takes orders (`order` in the pack's binding). */
  order?: true;
}

/**
 * What `item` is registered in the triggers directory as, or null for a file that is not: the
 * one rule for which files an apply registers. Nothing starts a `fire` one by itself; it is
 * there so Archon knows the file its command fires.
 */
export function registeredAs({
  kind,
  order,
}: Generated): 'clock' | 'run_ended' | 'asks_settled' | 'limit_used_up' | 'order' | 'fire' | null {
  if (
    kind === 'clock' ||
    kind === 'run_ended' ||
    kind === 'asks_settled' ||
    kind === 'limit_used_up'
  )
    return kind;
  return order === true ? 'order' : kind === 'fire' ? 'fire' : null;
}

/** How to register files the engine reads from the triggers directory. */
function triggerAddSteps(files: readonly Generated[], heading: string, starts: string): string[] {
  if (files.length === 0) return [];
  return [
    '',
    `${heading}. Add each to the triggers directory, where it is active at once: it starts its workflow ${starts}. Then list and check them with \`archon trigger check\`; \`archon trigger remove <binding id>\` turns one off. \`--apply\` does all of this for the pack's whole set, except what you turned off:`,
    ...files.map(
      item =>
        `  archon trigger add ${shellWord(item.path)}${item.outcome !== undefined ? `  # outcome '${item.outcome}'` : item.option !== undefined ? `  # option '${item.option}'` : ''}`
    ),
  ];
}

/** How the fire-only files are registered, unless an apply did, and started. */
function fireSteps(fires: readonly Generated[], applied: boolean): string[] {
  if (fires.length === 0) return [];
  return [
    '',
    'Fire-only bindings. Nothing schedules these; a run or an operator starts each with:',
    ...fires.flatMap(fire => [
      ...(!applied && registeredAs(fire) === 'fire'
        ? [`  archon trigger add ${shellWord(fire.path)}`]
        : []),
      `  archon trigger fire --binding ${shellWord(fire.path)}`,
    ]),
    `${applied ? 'Each is registered' : '`trigger add` registers one'}, so \`archon event list\` shows the command that fires it.`,
  ];
}

const serverHost = ({ hostId }: Target): string =>
  `A server starts them when its install's trigger host is ${hostId} (trigger whoami prints it).`;

/** What starts the clock bindings an apply registered. */
function clockSteps(clocks: readonly Generated[], target: Target): string[] {
  if (clocks.length === 0) return [];
  return [
    '',
    `Clock bindings. They start only while \`archon serve\` or the wake job runs. ${serverHost(target)} See whether one runs, or install the wake job:`,
    '  archon event list',
    '  archon workflow wake schedule install',
  ];
}

/** How the event bindings are registered, unless an apply did, and what uses them. */
function eventSteps(events: readonly Generated[], target: Target, applied: boolean): string[] {
  if (events.length === 0) return [];
  const host = serverHost(target);
  if (applied)
    return [
      '',
      `Event bindings. A running server or \`archon workflow wake --watch\` uses them on its next pass, and its reads need a GitHub credential. ${host} What is there when a binding is first read, such as a label already on an issue, starts nothing. Check that a watcher runs them with:`,
      '  archon trigger check',
    ];
  return [
    '',
    `Event bindings. \`--apply\` registers the pack's whole set on an install that has none of it, keeps to those it has afterwards, and adds the event source they need. To register one by hand, add it to an event source the install has (\`archon event list\` shows them). A running watcher uses it on its next pass; reading needs a GitHub credential and a source that observes (\`archon event source set <id> --every 180\`). ${host}`,
    ...events.map(event => `  archon event add ${shellWord(event.path)}`),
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
  const clocks = generated.filter(g => registeredAs(g) === 'clock');
  const lines = applied
    ? [
        ...clockSteps(clocks, target),
        ...(orders.length === 0
          ? []
          : [
              '',
              'Order bindings. An operator orders an item of the repository with:',
              `  ${ORDER_COMMAND}`,
            ]),
      ]
    : [
        ...triggerAddSteps(
          clocks,
          'Clock bindings',
          'at its times of day, while `archon serve` or the wake job runs'
        ),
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
        ...triggerAddSteps(
          generated.filter(g => registeredAs(g) === 'limit_used_up'),
          'Limit-used-up bindings',
          'when a start limit on an item is used up'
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
      'Timer bindings. Fire each once to check it, then schedule it. `schedule install` uses launchd on macOS, a systemd user timer on Linux and Task Scheduler on Windows; on another host it prints the command to schedule by hand. `--apply --schedule` schedules them all, except one you unscheduled:'
    );
    for (const timer of timers) {
      lines.push(
        `  archon trigger fire --binding ${shellWord(timer.path)}`,
        `  archon trigger schedule install --config ${shellWord(timer.path)}`
      );
    }
  }
  lines.push(
    ...fireSteps(
      generated.filter(g => g.kind === 'fire'),
      applied
    )
  );
  lines.push(...eventSteps(events, target, applied));
  return lines;
}

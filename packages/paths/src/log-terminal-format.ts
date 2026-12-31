import { styleText } from 'node:util';

type Color = Parameters<typeof styleText>[0];

const LEVEL_STYLES: Record<number, [name: string, color: Color]> = {
  10: ['TRACE', 'gray'],
  20: ['DEBUG', 'blue'],
  30: ['INFO', 'green'],
  40: ['WARN', 'yellow'],
  50: ['ERROR', 'red'],
  60: ['FATAL', 'bgRed'],
};

/** The caller decides that it writes to a terminal, so the check of stdout is skipped. */
function paint(color: Color, text: string): string {
  return styleText(color, text, { validateStream: false });
}

/** `2026-12-31 10:45:44.027 +0100`, in this machine's time zone. */
function localTime(time: number): string {
  const east = -new Date(time).getTimezoneOffset();
  const local = new Date(time + east * 60_000).toISOString().slice(0, 23).replace('T', ' ');
  const [hours, minutes] = [Math.trunc(Math.abs(east) / 60), Math.abs(east) % 60].map(part =>
    String(part).padStart(2, '0')
  );
  return `${local} ${east < 0 ? '-' : '+'}${hours}${minutes}`;
}

/** An error's JSON with each `stack` printed as lines. */
function withReadableStacks(json: string): string {
  return json.replace(/^( *)"stack": (".*"),?$/gm, (_line, indent: string, stack: string) => {
    const lines = (JSON.parse(stack) as string).split('\n');
    return [`${indent}"stack":`, ...lines.map(line => `${indent}    ${line}`)].join('\n');
  });
}

/** A JSON log line as a person reads it: level, local time and message, then a line per field. */
export function formatLogLine(line: string): string {
  const { level, time, pid, hostname, msg, ...fields } = JSON.parse(line) as {
    level: number;
    time: number;
  } & Record<string, unknown>;
  const [name, color] = LEVEL_STYLES[level];
  const message = msg === undefined ? '' : ` ${paint('cyan', String(msg))}`;
  const lines = [`${paint(color, name)} [${localTime(time)}]:${message}`];
  for (const [key, value] of Object.entries(fields)) {
    const json = JSON.stringify(value, null, 2).replaceAll('\n', '\n    ');
    lines.push(`    ${paint('magenta', key)}: ${key === 'err' ? withReadableStacks(json) : json}`);
  }
  return `${lines.join('\n')}\n`;
}

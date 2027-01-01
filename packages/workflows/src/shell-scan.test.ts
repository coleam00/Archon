import { describe, expect, test } from 'bun:test';
import { scanShellDollars } from './shell-scan';

/** The context of the one `$X` in `body`. */
const contextOf = (body: string) => scanShellDollars(body).get(body.indexOf('$X'))?.context;

describe('scanShellDollars', () => {
  test.each([
    'echo $X',
    'echo "it\'s $X"',
    // An unterminated quote opens nothing.
    "echo don't $X",
    "# don't\necho $X",
    "echo ${#V} $((1<<2)) 'x' $X",
    '(( v = 1 << SHIFT ))\necho $X',
    'echo "$(echo \'x\' "$X")"',
    'echo `echo "$X"`',
    'echo "${V:-it\'s $X}"',
    "cat <<<'x'; echo $X",
    'cat <<E\nit\'s "$X\nE',
    "cat <<E\nit's\nE\necho $X",
    "cat <<'A' <<B\n'\nA\n$X\nB",
  ])('expands: %j', body => {
    expect(contextOf(body)).toBe('expands');
  });

  test.each([
    "echo '$X'",
    'jq \'\n  .a == "$X"\n\' file',
    "echo $'a\\'$X'",
    "echo ${V:-'$X'}",
    'echo "$(jq \'.["$X"]\' file)"',
    "cat <<'E'\n$X\nE",
    'cat <<"E"\n$X\nE',
    'cat <<\\E\n$X\nE',
    'echo "$(cat <<\'E\'\n$X\nE\n)"',
    "cat <<E\n$(echo '$X')\nE",
    "cat <<-'A'\n\tx\n\tA\necho '$X'",
  ])('literal: %j', body => {
    expect(contextOf(body)).toBe('literal');
  });

  test.each([
    ['escaped', 'echo \\$X'],
    ['escaped', 'cat <<E\n\\$X\nE'],
    ['comment', "echo ok # it's $X"],
    ['expands', 'echo a#$X'],
  ] as const)('%s: %j', (context, body) => {
    expect(contextOf(body)).toBe(context);
  });
});

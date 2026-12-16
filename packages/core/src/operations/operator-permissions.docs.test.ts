import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OperationPermission } from './operation';
import { operatorDeclarations } from './operator-declarations';

const HEADING = '## Who can use each operator operation';

const PHRASE: Record<OperationPermission, string> = {
  anyone: 'Anyone who reaches the install',
  runStarter: "The run's starter or an admin",
  identified: 'Anyone identified; continuing a run needs its starter or an admin',
  conversationAccess: 'Whoever may reach the conversation',
  admin: 'Admin only',
};

test("the security page's table of who may use each operation is the declarations'", () => {
  const page = readFileSync(
    join(import.meta.dir, '../../../docs-web/src/content/docs/reference/security.md'),
    'utf8'
  ).replaceAll('\r\n', '\n'); // `* text=auto` checks the page out with CRLF on Windows
  const start = page.indexOf(`${HEADING}\n`);
  expect(start).not.toBe(-1);
  const end = page.indexOf('\n## ', start + HEADING.length);
  const rows = page
    .slice(start, end === -1 ? undefined : end)
    .split('\n')
    .filter(line => line.startsWith('| `'));
  const declared = Object.values(operatorDeclarations).map(
    ({ name, cli, http, permission }) =>
      `| \`${name}\` | \`archon ${cli.command.join(' ')}\` | \`${http.method.toUpperCase()} ${http.path}\` | ${PHRASE[permission]} |`
  );
  expect(rows.sort()).toEqual(declared.sort());
});

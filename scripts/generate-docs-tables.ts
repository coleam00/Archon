#!/usr/bin/env bun
/**
 * Writes the sections of docs pages whose facts the code already declares: what each entry of
 * the Archon home holds (`HOME_ENTRIES`), who may use each operator operation
 * (`operatorDeclarations`), and the example workflows, whose fixtures CI runs. Each generated
 * section is everything under its heading; the rest of the page is written by hand.
 *
 * Usage:
 *   bun run scripts/generate-docs-tables.ts          # write
 *   bun run scripts/generate-docs-tables.ts --check  # verify (exit 2 if stale)
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PERMISSION_PHRASES } from '../packages/core/src/operations/operation';
import { operatorDeclarations } from '../packages/core/src/operations/operator-declarations';
import { HOME_ENTRIES } from '../packages/paths/src/home-backup';

const DOCS = resolve(import.meta.dir, '../packages/docs-web/src/content/docs');
const EXAMPLES = resolve(import.meta.dir, '../.archon/workflows/examples');

/** `page` with everything between `heading` and the next `## ` heading replaced by `body`. */
function replaceSection(page: string, heading: string, body: string): string {
  const start = page.indexOf(`\n${heading}\n`);
  if (start === -1) throw new Error(`No heading '${heading}' in the page.`);
  const from = start + heading.length + 2;
  const next = page.indexOf('\n## ', from);
  return `${page.slice(0, from)}\n${body}\n${next === -1 ? '' : page.slice(next)}`;
}

function homeEntries(inBackup: boolean): string {
  return Object.entries(HOME_ENTRIES)
    .filter(([, entry]) => (entry.backup !== 'skip') === inBackup)
    .map(([name, { holds }]) => `- \`${name}\`: ${holds}`)
    .join('\n');
}

function permissions(): string {
  const declarations = Object.values(operatorDeclarations);
  const lists = Object.entries(PERMISSION_PHRASES)
    .map(([permission, who]) => {
      const commands = declarations
        .filter(declaration => declaration.permission === permission)
        .map(({ cli }) => `\`${cli.command.join(' ')}\``);
      return `- **${who}:** ${[...new Set(commands)].join(', ')}.`;
    })
    .join('\n');
  return `The CLI acts as the operator, who may use them all. In a chat it acts as the person who sent the message. \`archon <command> --help\` also shows what a command deletes and how it can refuse.\n\n${lists}`;
}

function example(name: string): string {
  const yaml = readFileSync(join(EXAMPLES, name, `${name}.yaml`), 'utf8');
  return `\`\`\`yaml\n${yaml.replaceAll('\r\n', '\n').trimEnd()}\n\`\`\``;
}

const SECTIONS: readonly { page: string; heading: string; body: () => string }[] = [
  { page: 'reference/home.md', heading: '## In a backup', body: () => homeEntries(true) },
  { page: 'reference/home.md', heading: '## Not in a backup', body: () => homeEntries(false) },
  { page: 'reference/security.md', heading: '## Who may use which command', body: permissions },
  {
    page: 'guides/checked-answer.md',
    heading: '## The workflow',
    body: () => example('checked-answer'),
  },
  {
    page: 'guides/agree-or-ask.md',
    heading: '## The workflow',
    body: () => example('agree-or-ask'),
  },
];

if (import.meta.main) {
  const check = process.argv.includes('--check');
  for (const page of new Set(SECTIONS.map(section => section.page))) {
    const path = join(DOCS, page);
    const current = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
    const generated = SECTIONS.filter(section => section.page === page).reduce(
      (text, { heading, body }) => replaceSection(text, heading, body()),
      current
    );
    if (generated === current) continue;
    if (check) {
      console.error(`${page} is stale.\nRun: bun run generate:docs-tables`);
      process.exitCode = 2;
    } else {
      writeFileSync(path, generated);
      console.log(`Generated ${path}`);
    }
  }
}

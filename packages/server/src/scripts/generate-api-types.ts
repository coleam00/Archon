import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { OpenAPIHono } from '@hono/zod-openapi';
import { registerApiRoutes } from '../routes/api';
import { openApiTypes } from './openapi-types';

const OUTPUT_PATH = resolve(import.meta.dir, '../../../web/src/lib/api.generated.d.ts');
/** Far above the formatter's normal cost: it ends a stalled child, which nothing else would. */
const FORMATTER_TIMEOUT_MS = 60_000;
/** The formatted file is its output, which is past the 1 MiB `spawnSync` allows by default. */
const FORMATTER_MAX_BUFFER = 64 * 1024 * 1024;

export function formatApiTypes(output: string): string {
  const formatted = spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve('@biomejs/biome/bin/biome')),
      'format',
      `--stdin-file-path=${OUTPUT_PATH}`,
    ],
    {
      input: output,
      encoding: 'utf8',
      timeout: FORMATTER_TIMEOUT_MS,
      maxBuffer: FORMATTER_MAX_BUFFER,
      windowsHide: true,
    }
  );
  if (formatted.error) throw formatted.error;
  if (formatted.status !== 0) {
    throw new Error(
      `Biome failed formatting API types (exit ${formatted.status}): ${formatted.stderr}`
    );
  }
  return formatted.stdout;
}

async function generateApiTypes(): Promise<string> {
  const app = new OpenAPIHono();
  registerApiRoutes(app, {} as never, {} as never);

  const response = await app.request('/api/openapi.json');
  if (!response.ok) {
    throw new Error(`OpenAPI route returned ${response.status}.`);
  }

  return formatApiTypes(openApiTypes(await response.json()));
}

export type ApiTypesOutcome = 'ok' | 'stale' | 'written';

/**
 * Decides what to do with freshly generated types. Check mode must never write:
 * the CI guard only means anything if a stale tree stays stale, so the same
 * `--check` a developer runs reproduces the failure instead of quietly fixing it.
 */
export async function applyApiTypes(options: {
  outputPath: string;
  generated: string;
  checkOnly: boolean;
}): Promise<ApiTypesOutcome> {
  const { outputPath, generated, checkOnly } = options;
  if (!checkOnly) {
    await writeFile(outputPath, generated);
    return 'written';
  }

  // A Windows checkout with core.autocrlf holds byte-different but equivalent
  // content, so compare on normalized line endings rather than failing the guard.
  const existing = await readFile(outputPath, 'utf8');
  return existing.replace(/\r\n/g, '\n') === generated ? 'ok' : 'stale';
}

if (import.meta.main) {
  try {
    const outcome = await applyApiTypes({
      outputPath: OUTPUT_PATH,
      generated: await generateApiTypes(),
      checkOnly: process.argv.includes('--check'),
    });
    if (outcome === 'stale') {
      console.error('api.generated.d.ts is stale.\nRun: bun run generate:api-types');
      process.exit(2);
    }
    console.log(outcome === 'ok' ? 'check:api-types OK' : `Generated ${OUTPUT_PATH}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

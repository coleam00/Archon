import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { normalize, join } from 'path';
import { isPathInside } from '@archon/paths';
import { readRunArtifact } from '@archon/paths/run-artifacts';
import { noRunFilesRefusal } from '@archon/core/operations/run-files-operations';
import type { NamedRunFiles, RunFilesReader } from '@archon/core/workflows/run-files-read';
import { apiError, getLog, jsonError } from './api-route-kit';

const getArtifactContentRoute = createRoute({
  method: 'get',
  path: '/api/artifacts/{runId}/{filename}',
  tags: ['Workflows'],
  summary: 'Read a workflow artifact file',
  description:
    "Returns the file's exact bytes. The type is `text/markdown` for a `.md` file and " +
    '`text/plain` for any other text, HTML and SVG included; a file that holds a NUL byte is ' +
    'binary and is `application/octet-stream`. A link that points out of the artifact directory is a 404.',
  request: {
    params: z.object({
      runId: z.string(),
      filename: z.string().openapi({
        description:
          'The complete relative filename encoded as one path value, including slash characters.',
      }),
    }),
  },
  responses: {
    200: {
      description: 'Artifact file contents',
      content: {
        'text/plain': { schema: z.string() },
        'text/markdown': { schema: z.string() },
        'application/octet-stream': { schema: z.string().openapi({ format: 'binary' }) },
      },
    },
    400: jsonError('Invalid artifact path or filename'),
    404: jsonError('Run or artifact not found'),
    500: jsonError('Server error'),
  },
});

/** The run's artifacts directory, or the 404 that says why there is none to read. */
async function locateArtifacts(
  c: Context,
  runFiles: RunFilesReader,
  runId: string
): Promise<string | Response> {
  let named: NamedRunFiles;
  try {
    named = await runFiles.locate(runId, 'artifacts');
  } catch (error) {
    getLog().error({ err: error, runId }, 'artifacts.run_lookup_failed');
    return apiError(c, 500, 'Failed to look up workflow run');
  }
  return named.kind === 'located'
    ? named.dir
    : apiError(c, 404, noRunFilesRefusal(runId, named).message);
}

/**
 * The type a browser is told. A workflow wrote the file, so nothing it can run is named as
 * such, and `nosniff` keeps it from deciding otherwise. Only a NUL byte makes a file binary:
 * a log cut in the middle of a character is still text a person can read.
 */
function artifactContentType(filename: string, bytes: Buffer): string {
  if (bytes.includes(0)) return 'application/octet-stream';
  return filename.endsWith('.md') ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8';
}

/**
 * One artifact as raw bytes, for the browser. Everything else that reads a run's files calls the
 * `runArtifacts` operation, which also lists them.
 */
export function registerArtifactRoutes(app: OpenAPIHono, runFiles: RunFilesReader): void {
  // GET /api/artifacts/:runId/* - Serve workflow artifact file contents
  // The wildcard captures the filename (e.g. "plan.md", "subdir/report.md").
  // Path traversal is blocked: any segment containing ".." is rejected.
  // Publish encoded filenames separately so existing unencoded nested URLs
  // continue to use the wildcard handler without OpenAPI parameter validation.
  app.openAPIRegistry.registerPath(getArtifactContentRoute);
  app.get('/api/artifacts/:runId/*', async c => {
    const runId = c.req.param('runId');
    const artifactsDir = await locateArtifacts(c, runFiles, runId);
    if (typeof artifactsDir !== 'string') return artifactsDir;

    // Hono wildcards match but don't capture — extract filename from the URL path.
    // c.req.path is NOT percent-decoded, so we decode it manually.
    const prefix = `/api/artifacts/${runId}/`;
    const rawEncoded = c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) : '';
    let rawFilename: string;
    try {
      rawFilename = decodeURIComponent(rawEncoded);
    } catch {
      return apiError(c, 400, 'Invalid filename');
    }

    // Block path traversal: reject if any segment is ".." or contains null bytes
    if (
      !rawFilename ||
      rawFilename.includes('\0') ||
      rawFilename.split('/').some(s => s === '..')
    ) {
      return apiError(c, 400, 'Invalid filename');
    }

    // Normalize and ensure relative (no leading slash)
    const filename = normalize(rawFilename).replace(/^[/\\]+/, '');
    if (!filename) {
      return apiError(c, 400, 'Invalid filename');
    }

    // On Windows `\` separates segments too, so the check above does not see `..\`.
    if (
      !isPathInside(artifactsDir, join(artifactsDir, filename), {
        includeRoot: true,
        lexical: true,
      })
    ) {
      getLog().warn({ runId, filename, artifactsDir }, 'artifacts.path_escape_blocked');
      return apiError(c, 400, 'Invalid filename');
    }

    const artifact = await readRunArtifact(artifactsDir, filename);
    switch (artifact.kind) {
      case 'file':
        return new Response(artifact.bytes, {
          headers: {
            'Content-Type': artifactContentType(filename, artifact.bytes),
            'X-Content-Type-Options': 'nosniff',
          },
        });
      case 'unreadable':
        getLog().error({ err: artifact.error, runId, filename }, 'artifacts.read_failed');
        return apiError(c, 500, 'Failed to read artifact file');
      case 'outside':
        getLog().warn({ runId, filename, artifactsDir }, 'artifacts.symlink_escape_blocked');
        return apiError(c, 404, 'Artifact file not found');
      case 'directory':
      case 'missing':
        return apiError(c, 404, 'Artifact file not found');
    }
  });
}

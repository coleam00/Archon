import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { normalize, join } from 'path';
import { isPathInside } from '@archon/paths';
import {
  listRunArtifacts,
  readRunArtifact,
  resolveRunArtifact,
  resolveRunArtifactsDir,
} from '@archon/paths/run-artifacts';
import * as codebaseDb from '@archon/core/db/codebases';
import * as workflowDb from '@archon/core/db/workflows';
import { apiError, getLog, jsonError, openApiRouteRegistrar } from './api-route-kit';
import { listArtifactsResponseSchema } from './schemas/workflow.schemas';

const listRunArtifactsRoute = createRoute({
  method: 'get',
  path: '/api/runs/{runId}/artifacts',
  tags: ['Workflows'],
  summary: "List a run's artifact files",
  description:
    "Walks the run's artifact directory and returns relative file paths with size + " +
    "mtime. Drives the console Artifacts tab. Leaves out the engine's own " +
    '`.archon` child at the root, the same rule `archon workflow get` applies; a ' +
    "workflow's own dotfiles are listed. Resolves for every project kind — " +
    "`owner/repo`, `_local/<basename>`, and `_folder/<slug>` — preferring the run's " +
    'persisted `output_root` and re-deriving from the codebase when it is absent or ' +
    'no longer inside ARCHON_HOME. A link is listed when it names a file inside the ' +
    'directory; one that points out, at a directory or at nothing is left out. What ' +
    'could not be read is named in `unreadable` and the rest is still listed, so a run ' +
    'wrote nothing only when both lists are empty. Returns 404 when the output location ' +
    'cannot be resolved at all.',
  request: {
    params: z.object({ runId: z.string() }),
  },
  responses: {
    200: {
      content: { 'application/json': { schema: listArtifactsResponseSchema } },
      description: 'OK',
    },
    400: jsonError('Bad request'),
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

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

type FileEntry = z.infer<typeof listArtifactsResponseSchema>['files'][number];

/** The run's artifacts directory, or the one answer both artifact routes give when there is none. */
async function locateRunArtifacts(c: Context, runId: string): Promise<string | Response> {
  if (!/^[A-Za-z0-9_-]+$/.test(runId)) return apiError(c, 400, 'Invalid run id');

  let run: Awaited<ReturnType<typeof workflowDb.getWorkflowRun>>;
  try {
    run = await workflowDb.getWorkflowRun(runId);
  } catch (error) {
    getLog().error({ err: error, runId }, 'artifacts.run_lookup_failed');
    return apiError(c, 500, 'Failed to look up workflow run');
  }
  if (!run) return apiError(c, 404, 'Workflow run not found');

  let codebase: Awaited<ReturnType<typeof codebaseDb.getCodebase>> = null;
  if (run.codebase_id) {
    try {
      codebase = await codebaseDb.getCodebase(run.codebase_id);
    } catch (error) {
      getLog().error(
        { err: error, runId, codebaseId: run.codebase_id },
        'artifacts.codebase_lookup_failed'
      );
      return apiError(c, 500, 'Failed to look up codebase');
    }
  }

  const artifactsDir = resolveRunArtifactsDir(run, codebase);
  if (artifactsDir === null) {
    getLog().warn({ runId, codebaseId: run.codebase_id }, 'artifacts.output_location_unresolved');
    return apiError(
      c,
      404,
      'Artifacts not available: could not resolve this run’s output location'
    );
  }
  return artifactsDir;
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

export function registerArtifactRoutes(app: OpenAPIHono): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);

  // GET /api/runs/:runId/artifacts - List artifact files for a run.
  // Walks the run's artifact directory and returns relative file paths with
  // size + mtime. Used by the console's Artifacts tab; the existing
  // `workflow_artifact` event stream is too sparse (bash/script nodes write
  // straight to $ARTIFACTS_DIR without emitting an event) to drive a file
  // browser on its own.
  registerOpenApiRoute(listRunArtifactsRoute, async c => {
    const runId = c.req.param('runId') ?? '';
    const artifactsDir = await locateRunArtifacts(c, runId);
    if (typeof artifactsDir !== 'string') return artifactsDir;

    const listing = await listRunArtifacts(artifactsDir, { engineFiles: 'skip' });
    const files: FileEntry[] = [];
    const unreadable = [...listing.unreadable];
    for (const path of listing.paths) {
      // The content route below refuses anything that is not a file inside.
      const artifact = await resolveRunArtifact(artifactsDir, path);
      if (artifact.kind === 'file') {
        files.push({ path, size: artifact.size, modifiedAt: artifact.modifiedAt.toISOString() });
      } else if (artifact.kind === 'unreadable') {
        unreadable.push({ path, error: artifact.error });
      }
    }
    for (const { path, error } of unreadable) {
      getLog().warn({ err: error, runId, path }, 'artifacts.entry_unreadable');
    }

    files.sort((a, b) => a.path.localeCompare(b.path));
    return c.json({ files, unreadable: unreadable.map(({ path }) => path) });
  });

  // GET /api/artifacts/:runId/* - Serve workflow artifact file contents
  // The wildcard captures the filename (e.g. "plan.md", "subdir/report.md").
  // Path traversal is blocked: any segment containing ".." is rejected.
  // Publish encoded filenames separately so existing unencoded nested URLs
  // continue to use the wildcard handler without OpenAPI parameter validation.
  app.openAPIRegistry.registerPath(getArtifactContentRoute);
  app.get('/api/artifacts/:runId/*', async c => {
    const runId = c.req.param('runId');
    const artifactsDir = await locateRunArtifacts(c, runId);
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
